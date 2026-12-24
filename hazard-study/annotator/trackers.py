"""Box propagation backends.

Design (same pattern as CVAT / Label Studio / Supervisely):
  * the annotator's box on a frame is an authoritative keyframe;
  * a tracker propagates it frame by frame until the stop frame
    (hazard end, next manual keyframe, or video end);
  * if the tracker thinks the object is lost it STOPS and reports the frame,
    so the annotator redraws the box there (or marks it not visible) and
    tracks again from that point.

Backends
  sam2 : SAM 2.1 hiera-tiny video predictor (needs NVIDIA GPU + torch + sam2).
         Box prompt -> mask -> tight box each frame; empty mask = lost.
         Robust to occlusion / shape change; handles smoke, debris, etc.
  vit  : OpenCV TrackerVit (ships with this tool, CPU, ~50+ fps at 1280 px).
         Tracking score < threshold for a few frames, implausible size jump,
         or leaving the image = lost.
All boxes are [x, y, w, h] in the coordinates of the frames passed in.
"""
import os, shutil, tempfile
from pathlib import Path

import cv2
import numpy as np


def _sane(box, prev, ref, W, H):
    """Heuristic drift check shared by backends."""
    x, y, w, h = box
    if w < 3 or h < 3:
        return False
    # mostly outside the image
    ix = max(0, min(x + w, W) - max(x, 0)); iy = max(0, min(y + h, H) - max(y, 0))
    if ix * iy < 0.3 * w * h:
        return False
    a, ap, ar = w * h, prev[2] * prev[3], ref[2] * ref[3]
    if a > 2.2 * ap or a < ap / 2.2:          # sudden jump between frames
        return False
    if a > 25 * ar or a < ar / 25:            # absurd vs. the annotator's box
        return False
    return True


class VitBackend:
    name = "vit"
    LOST_SCORE = 0.25
    PATIENCE = 3          # consecutive low-score frames before declaring lost

    def __init__(self, model_path):
        self.model_path = str(model_path)
        if not Path(self.model_path).exists():
            raise FileNotFoundError(self.model_path)

    def describe(self):
        return dict(name=self.name, label="OpenCV ViT tracker (CPU)", gpu=False)

    def track(self, vf, start, box, stop, step, cancel, emit):
        p = cv2.TrackerVit_Params(); p.net = self.model_path
        trk = cv2.TrackerVit_create(p)
        frame = vf.bgr(start); H, W = frame.shape[:2]
        trk.init(frame, tuple(int(round(v)) for v in box))
        prev = ref = list(box)
        low, pending = 0, []                       # low-score frames held back
        for i in range(start + step, stop + step, step):
            if cancel.is_set():
                return
            ok, b = trk.update(vf.bgr(i))
            b = [float(v) for v in b]
            score = trk.getTrackingScore()
            if not ok or not _sane(b, prev, ref, W, H):
                emit(pending[0][0] if pending else i, None); return
            if score < self.LOST_SCORE:
                low += 1; pending.append((i, b))
                if low >= self.PATIENCE:
                    emit(pending[0][0], None); return
                continue
            for j, pb in pending:                  # recovered: keep held boxes
                emit(j, pb)
            low, pending = 0, []
            emit(i, b); prev = b


class Sam2Backend:
    name = "sam2"
    CHUNK = 120           # frames per SAM2 window (bounds GPU/CPU memory)
    MODEL = "facebook/sam2.1-hiera-tiny"

    def __init__(self):
        import torch
        from sam2.sam2_video_predictor import SAM2VideoPredictor
        if not torch.cuda.is_available():
            raise RuntimeError("no CUDA GPU")
        self.torch = torch
        self.pred = SAM2VideoPredictor.from_pretrained(self.MODEL, device="cuda")
        self.gpu = torch.cuda.get_device_name(0)

    def describe(self):
        return dict(name=self.name, label=f"SAM 2.1 tiny on {self.gpu}", gpu=True)

    @staticmethod
    def _mask_box(m):
        ys, xs = np.nonzero(m)
        if len(xs) < 10:
            return None
        # percentile box is robust to stray specks (smoke, rain, reflections)
        x0, x1 = np.percentile(xs, [0.5, 99.5]); y0, y1 = np.percentile(ys, [0.5, 99.5])
        return [float(x0), float(y0), float(x1 - x0 + 1), float(y1 - y0 + 1)]

    def track(self, vf, start, box, stop, step, cancel, emit):
        torch = self.torch
        order = list(range(start, stop + step, step))     # frames in tracking order
        prompt_box, prompt_mask = box, None
        H, W = vf.work_h, vf.work_w
        prev = ref = list(box)
        pos = 0
        while pos < len(order) - 1:
            win = order[pos: pos + self.CHUNK]
            tmp = tempfile.mkdtemp(prefix="sam2win_")
            try:
                for k, fi in enumerate(win):               # already-encoded JPEGs
                    with open(os.path.join(tmp, f"{k:05d}.jpg"), "wb") as f:
                        f.write(vf.jpegs[fi])
                with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
                    st = self.pred.init_state(tmp, offload_video_to_cpu=True, offload_state_to_cpu=False)
                    if prompt_mask is not None:
                        self.pred.add_new_mask(st, frame_idx=0, obj_id=1, mask=prompt_mask)
                    else:
                        x, y, w, h = prompt_box
                        self.pred.add_new_points_or_box(
                            st, frame_idx=0, obj_id=1, box=np.array([x, y, x + w, y + h], np.float32))
                    last_mask = None
                    for k, _ids, masks in self.pred.propagate_in_video(st, start_frame_idx=0):
                        if cancel.is_set():
                            return
                        if k == 0:
                            continue                       # prompt frame: keep annotator's box
                        m = (masks[0, 0] > 0).cpu().numpy()
                        b = self._mask_box(m)
                        fi = win[k]
                        if b is None or not _sane(b, prev, ref, W, H):
                            emit(fi, None); return
                        emit(fi, b); prev = b; last_mask = m
                    self.pred.reset_state(st)
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
                torch.cuda.empty_cache()
            if last_mask is None:
                return
            prompt_mask = last_mask                        # carry object into next window
            pos += len(win) - 1


def make(kind, models_dir):
    vit_path = Path(models_dir) / "object_tracking_vittrack_2023sep.onnx"
    if kind in ("auto", "sam2"):
        try:
            return Sam2Backend()
        except Exception as e:
            if kind == "sam2":
                raise
            print(f"  (SAM 2 not available: {e}. Using the CPU tracker.)")
    return VitBackend(vit_path)
