"""Hazard Annotator: local web tool for hazard onset/end + tracked bounding boxes.

Run:  python annotator/app.py            (opens http://127.0.0.1:8765 in your browser)
      python annotator/app.py --tracker vit   (force the CPU tracker)

Everything stays on this machine. Annotations are written to
<package>/annotations/<annotator>/<Videos_X>/<video>.json after every change.
"""
import argparse, hashlib, io, json, os, re, threading, time, uuid, zipfile, collections
from datetime import datetime, timezone
from pathlib import Path

import cv2
from flask import Flask, abort, g, jsonify, request, send_file, send_from_directory, Response

import trackers

TOOL_VERSION = "1.6"
HERE = Path(__file__).resolve().parent
PKG = HERE.parent
# A portable kit (make_kit.sh) has a number; its participants are numbered from <number>001, so that
# IDs of different kits never clash.
# A download kit (make_kit.sh 90 --download) is copied to many computers under one number, so its IDs
# end in six random characters instead of two, and the person sends the ratings back as a zip.
KIT_INFO = json.loads((PKG / "kit.json").read_text()) if (PKG / "kit.json").is_file() else {}
KIT, DOWNLOAD = KIT_INFO.get("kit", 0), bool(KIT_INFO.get("download"))
WORK_W = 1280                      # frames are served / tracked at this width
JPEG_Q = 88
# Hazard level: each hazard instance has exactly one level and its own onset/end.
# Boxes are required on every frame for immediate/latent; optional for imaginative
# (there may be no visible object - box the occluder / region if it helps).
LEVELS = [
    ("immediate", "Immediate hazard", "IMM"),
    ("latent", "Latent hazard", "LAT"),
    ("latent_imaginative", "Latent imaginative hazard", "IMG"),
]
BOX_OPTIONAL_LEVELS = {"latent_imaginative"}
# Whole-video "No hazard" must say which kind of no-hazard video it is.
NO_HAZARD_TYPES = [("normal", "Normal", "NORM"), ("hazard_background", "Hazard Background", "BG")]
# Sets annotated with ONE label for the whole video (no hazards / segments / boxes).
WHOLE_VIDEO_SETS = {"Videos_All"}
# Phone-slider sets: the video plays forward only on one screen while every participant moves a
# slider on their own phone (0-100 % "how hazardous is this right now"); one value per frame and
# participant. The videos are the finished exports of the object picker (planned path + objects
# painted): <study-root>/<id>/<id>_path_and_objects.mp4, only those marked done.
SLIDER_SETS = {"Test"}
CLASSES = [
    ("accident", "Accident / collision"),
    ("pedestrian", "Pedestrian"),
    ("bicycles", "Bicycle / cyclist"),
    ("motorist", "Motorist (car, motorbike, truck)"),
    ("animal", "Animal"),
    ("road_debris", "Road debris / obstacle"),
    ("airborne_falling", "Airborne / falling object"),
    ("low_visibility", "Low visibility (smoke, fog, glare)"),
    ("construction", "Construction / work zone"),
    ("emergency", "Emergency vehicle"),
    ("other", "Other (describe)"),
]

app = Flask(__name__, static_folder=str(HERE / "static"), static_url_path="/static")
ARGS = None
TRACKER = None
BOX = None                         # box.Store when the videos stay in a Box folder (videos.json)
ONLINE = None                      # online.Online when started with --online (participants log in)


# ---------------------------------------------------------------- frames
class VideoFrames:
    """All frames of one video, decoded once, kept as JPEG bytes at WORK_W."""

    def __init__(self, path):
        self.path = path
        cap = cv2.VideoCapture(str(path))
        if not cap.isOpened():
            raise IOError(f"cannot open {path}")
        self.fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        self.width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        self.height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        self.scale = WORK_W / self.width if self.width > WORK_W else 1.0
        self.work_w = int(round(self.width * self.scale))
        self.work_h = int(round(self.height * self.scale))
        self.jpegs = []
        while True:
            ok, f = cap.read()
            if not ok:
                break
            if self.scale != 1.0:
                f = cv2.resize(f, (self.work_w, self.work_h), interpolation=cv2.INTER_AREA)
            self.jpegs.append(cv2.imencode(".jpg", f, [cv2.IMWRITE_JPEG_QUALITY, JPEG_Q])[1].tobytes())
        cap.release()
        self.n = len(self.jpegs)

    def bgr(self, i):
        import numpy as np
        return cv2.imdecode(np.frombuffer(self.jpegs[i], np.uint8), cv2.IMREAD_COLOR)

    def meta(self):
        return dict(fps=self.fps, num_frames=self.n, width=self.width, height=self.height,
                    work_width=self.work_w, work_height=self.work_h)


_cache = collections.OrderedDict()
_cache_lock = threading.Lock()
_load_locks = collections.defaultdict(threading.Lock)


def frames(vset, video):
    key = (vset, video, video_path(vset, video).stat().st_mtime_ns)      # a replaced file is read again
    with _load_locks[key]:
        with _cache_lock:
            if key in _cache:
                _cache.move_to_end(key)
                return _cache[key]
        vf = VideoFrames(video_path(vset, video))
        with _cache_lock:
            _cache[key] = vf
            while len(_cache) > 4:
                _cache.popitem(last=False)
        return vf


# ---------------------------------------------------------------- paths
SAFE = re.compile(r"^[A-Za-z0-9_.\-]+$")


def check(name):
    if not name or not SAFE.match(name) or name.startswith("."):
        abort(400, f"bad name: {name!r}")
    return name


_study = dict(t=0.0, videos=[])


def study_videos():
    """Names ("59.mp4") of the finished picker videos; re-read every few seconds."""
    if BOX:
        return sorted((v + ".mp4" for v in BOX.videos), key=video_order)
    if time.time() - _study["t"] > 5:
        out = []
        for d in Path(ARGS.study_root).glob("[0-9]*"):
            try:
                with open(d / "selection.json", encoding="utf-8") as f:
                    done = json.load(f).get("status") == "done"
            except (OSError, ValueError):
                continue
            if done and (d / f"{d.name}_path_and_objects.mp4").is_file():
                out.append(d.name + ".mp4")
        _study.update(t=time.time(), videos=sorted(out, key=video_order))
    return _study["videos"]


def video_order(s):
    n = s.split(".")[0]
    return (int(n) if n.isdigit() else 1e12, s)


def video_sets():
    root = Path(ARGS.videos_root)
    real = sorted(p.name for p in root.iterdir() if p.is_dir() and p.name.startswith("Videos_"))
    return (sorted(SLIDER_SETS) if study_videos() else []) + real


def list_videos(vset):
    if check(vset) in SLIDER_SETS:
        return list(study_videos())
    return sorted((p.name for p in (Path(ARGS.videos_root) / vset).glob("*.mp4")), key=video_order)


def video_path(vset, video):
    check(video)
    if check(vset) in SLIDER_SETS:
        n = Path(video).stem
        p = Path(ARGS.study_root) / n / f"{n}_path_and_objects.mp4"
        if BOX and n in BOX.videos:
            try:
                p = BOX.get(n)
            except OSError as e:            # includes no internet; the page tries again
                print(f"  Box     : video {n}: {e}", flush=True)
                abort(503, "The video could not be loaded from Box. Check the internet connection.")
    else:
        p = Path(ARGS.videos_root) / vset / video
    if not p.is_file():
        abort(404)
    return p


def ann_path(user, vset, video):
    return Path(ARGS.out) / check(user) / check(vset) / (Path(check(video)).stem + ".json")


def clean_user(name):
    name = re.sub(r"[^A-Za-z0-9_\-]+", "_", (name or "").strip()).strip("_")
    return name[:40]


# ---------------------------------------------------------------- annotations
def blank(user, vset, video):
    return dict(tool_version=TOOL_VERSION, annotator=user, set=vset, video=video,
                status="not_started", no_hazard=False, notes="", next_id=1, hazards=[])


def load_ann(user, vset, video):
    p = ann_path(user, vset, video)
    if p.exists():
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return blank(user, vset, video)


def video_labels(ann):
    """Whole-video categories (multi-select). Older files stored a single `video_label`."""
    labs = ann.get("video_labels")
    if labs is None:
        labs = [ann["video_label"]] if ann.get("video_label") else []
    return list(labs)


def validate(ann, n_frames, vset=None):
    """Return list of human-readable problems (empty = complete)."""
    if vset in SLIDER_SETS:
        vals = (ann.get("hazard_trace") or {}).get("values") or []
        if len(vals) != n_frames or any(not isinstance(v, (int, float)) or not 0 <= v <= 100 for v in vals):
            return ["Slider recording incomplete: play the video to the end with the phone connected."]
        return []
    if vset in WHOLE_VIDEO_SETS:
        labs = video_labels(ann)
        if ann.get("no_hazard"):     # whole video explicitly marked as having no hazard
            if labs:
                return ["Marked 'No hazard' but a category is also selected."]
            if ann.get("no_hazard_type") not in {k for k, _, _ in NO_HAZARD_TYPES}:
                return ["No hazard: choose Normal or Hazard Background."]
            return []
        if not labs:
            return ["Choose at least one category for the whole video (immediate / latent happening / latent imaginative)."]
        probs = []
        bad = [l for l in labs if l not in {k for k, _, _ in LEVELS}]
        if bad:
            probs.append(f"Unknown category: {', '.join(bad)}")
        types = ann.get("video_types") or []
        if not types:
            probs.append("Tick at least one hazard type (pedestrian, motorist, ...).")
        if [t for t in types if t not in {k for k, _ in CLASSES}]:
            probs.append("Unknown hazard type.")
        if "other" in types and not (ann.get("video_other_label") or "").strip():
            probs.append("Hazard type 'Other' is ticked but not described.")
        return probs
    probs = []
    if ann.get("live_pass_done") is False:
        probs.append("First pass not finished: play the video to the end (forward only) first.")
    if ann.get("no_hazard"):
        if ann.get("hazards"):
            probs.append("Marked 'no hazard' but hazards exist.")
        return probs
    if not ann.get("hazards"):
        probs.append("No hazards added (use 'No hazard in this video' if that is correct).")
    for h in ann.get("hazards", []):
        hid = h["id"]
        if h.get("level") not in {k for k, _, _ in LEVELS}:
            probs.append(f"{hid}: no hazard level selected (immediate / latent / latent imaginative).")
        if not h.get("class"):
            probs.append(f"{hid}: no hazard type selected.")
        if h.get("class") == "other" and not h.get("other_label", "").strip():
            probs.append(f"{hid}: type is 'Other' but no description given.")
        on, en = h.get("onset"), h.get("end")
        if on is None:
            probs.append(f"{hid}: onset not set.")
        if en is None:
            probs.append(f"{hid}: end not set.")
        if on is not None and en is not None:
            if en < on:
                probs.append(f"{hid}: end is before onset.")
            elif h.get("level") not in BOX_OPTIONAL_LEVELS:
                boxes = h.get("boxes", {})
                miss = [f for f in range(on, min(en, n_frames - 1) + 1) if str(f) not in boxes]
                if miss:
                    probs.append(f"{hid}: {len(miss)} frame(s) between onset and end have no box "
                                 f"(first missing: frame {miss[0]}). Track, draw, or mark 'not visible'.")
    return probs


def finalize(ann, meta):
    """Add derived, read-only fields (times in seconds, box summary)."""
    fps = meta["fps"]
    ann["video_meta"] = meta
    for h in ann.get("hazards", []):
        h["onset_time_s"] = None if h.get("onset") is None else round(h["onset"] / fps, 3)
        h["end_time_s"] = None if h.get("end") is None else round(h["end"] / fps, 3)
        b = h.get("boxes", {})
        h["box_summary"] = dict(collections.Counter(v.get("src", "?") for v in b.values()))
    return ann


def save_ann(user, vset, video, ann):
    p = ann_path(user, vset, video)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(ann, f, indent=1)
    os.replace(tmp, p)


# ---------------------------------------------------------------- routes
from werkzeug.exceptions import HTTPException


@app.errorhandler(HTTPException)
def json_error(e):          # the UI shows `description` to the annotator
    return jsonify(error=e.name, description=e.description), e.code


@app.get("/")
def index():
    return send_from_directory(HERE / "static", "index.html")


@app.get("/api/config")
def config():
    if ONLINE:
        return jsonify(online=True, user=g.pid, sets=sorted(SLIDER_SETS), slider_sets=sorted(SLIDER_SETS), whole_video_sets=[],
                       break_minutes=ARGS.break_every, classes=[], levels=[], tracker=dict(label=""))
    return jsonify(classes=[dict(key=k, label=l) for k, l in CLASSES],
                   levels=[dict(key=k, label=l, short=a, box_optional=k in BOX_OPTIONAL_LEVELS) for k, l, a in LEVELS],
                   sets=video_sets(), whole_video_sets=sorted(WHOLE_VIDEO_SETS),
                   slider_sets=sorted(SLIDER_SETS), break_minutes=ARGS.break_every,
                   no_hazard_types=[dict(key=k, label=l, short=a) for k, l, a in NO_HAZARD_TYPES],
                   tracker=TRACKER.describe(), tool_version=TOOL_VERSION,
                   download=DOWNLOAD, upload_url=KIT_INFO.get("upload_url", ""))


@app.post("/api/login")
def login():
    user = clean_user((request.get_json(silent=True) or {}).get("name"))
    if len(user) < 2:
        abort(400, "Please enter a name of at least 2 letters/digits.")
    (Path(ARGS.out) / user).mkdir(parents=True, exist_ok=True)
    return jsonify(user=user)


@app.get("/api/videos/<user>/<vset>")
def videos(user, vset):
    out = []
    for v in list_videos(vset):
        p = ann_path(user, vset, v)
        st, nh, lab, noh, nht = "not_started", 0, [], False, None
        if p.exists():
            try:
                with open(p, encoding="utf-8") as f:
                    a = json.load(f)
                st, nh = a.get("status", "in_progress"), len(a.get("hazards", []))
                lab = video_labels(a)
                noh = bool(a.get("no_hazard"))
                nht = a.get("no_hazard_type")
            except Exception:
                st = "error"
        out.append(dict(video=v, status=st, n_hazards=nh, video_labels=lab, no_hazard=noh, no_hazard_type=nht))
    return jsonify(videos=out)


@app.get("/api/meta/<vset>/<video>")
def meta(vset, video):
    return jsonify(study_meta(vset, video))


def study_meta(vset, video):
    return ONLINE.meta(vset, video) if ONLINE else frames(vset, video).meta()


@app.get("/api/frame/<vset>/<video>/<int:i>")
def frame(vset, video, i):
    vf = frames(vset, video)
    if not 0 <= i < vf.n:
        abort(404)
    r = Response(vf.jpegs[i], mimetype="image/jpeg")
    r.headers["Cache-Control"] = "private, max-age=3600"
    return r


@app.get("/api/ann/<user>/<vset>/<video>")
def get_ann(user, vset, video):
    return jsonify(load_ann(user, vset, video))


@app.put("/api/ann/<user>/<vset>/<video>")
def put_ann(user, vset, video):
    ann = request.get_json(silent=True)
    if not isinstance(ann, dict) or not isinstance(ann.get("hazards", []), list):
        abort(400, "Annotation must be a JSON object.")
    ann.update(annotator=user, set=vset, video=video, tool_version=TOOL_VERSION,
               updated_utc=datetime.now(timezone.utc).isoformat(timespec="seconds"))
    m = frames(vset, video).meta()
    probs = validate(ann, m["num_frames"], vset)
    if ann.get("status") == "done" and probs and not request.args.get("force"):
        ann["status"] = "in_progress"           # keep the work, but not marked complete
        save_ann(user, vset, video, finalize(ann, m))
        return jsonify(ok=False, problems=probs), 409
    if ann.get("status") == "not_started":
        ann["status"] = "in_progress"
    ann["forced_complete"] = bool(ann.get("status") == "done" and probs)
    save_ann(user, vset, video, finalize(ann, m))
    return jsonify(ok=True, problems=probs, status=ann["status"])


@app.get("/api/export/<user>")
def export(user):
    root = Path(ARGS.out) / check(user)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(root.rglob("*.json")):
            z.write(p, Path(user) / p.relative_to(root))
    buf.seek(0)
    stamp = datetime.now().strftime("%Y%m%d_%H%M")
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name=f"hazard_annotations_{user}_{stamp}.zip")


# ---------------------------------------------------------------- participants
# Every participant gets an ID such as P007-K4 (number + two random characters, so that a typing
# mistake does not open somebody else's work). No names are stored. All recordings of one
# participant are in <out>/<ID>/<set>/<video>.json.
# People can also choose the first part themselves (MARIA-7KQ2XA). The program adds six random characters,
# so that two people who choose the same ID on different computers stay apart; on the same computer the
# chosen part alone is enough to continue.
PID_RE = re.compile(r"^(?:P\d{3,}-[A-Z2-9]{2}|[A-Z0-9]{3,12}-[A-Z2-9]{6})$")
ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
PEOPLE_LOCK = threading.Lock()


def plain_id(text):
    return re.sub(r"[\s._-]", "", str(text or "")[:60]).upper()


def new_participant(chosen=None):
    import secrets
    if chosen is not None:
        name = plain_id(chosen)
        if not re.match(r"^[A-Z0-9]{3,12}$", name):
            abort(400, "Use 3 to 12 letters or numbers (A-Z, 0-9).")
    with PEOPLE_LOCK:
        root = Path(ARGS.out)
        root.mkdir(parents=True, exist_ok=True)
        if chosen is not None and any(PID_RE.match(p.name) and name in (p.name.split("-")[0], plain_id(p.name)) for p in root.iterdir()):
            abort(409, f"{name} already exists on this computer. If it is yours, go back and continue with it. Otherwise choose another one.")
        used = [int(p.name[1:].split("-")[0]) for p in root.iterdir() if re.match(r"^P\d{3,}-", p.name) and PID_RE.match(p.name)]
        pid = f"{name}-" + "".join(secrets.choice(ABC) for _ in range(6)) if chosen is not None else f"P{max(used, default=KIT * 1000) + 1:03d}-" + "".join(secrets.choice(ABC) for _ in range(6 if DOWNLOAD else 2))
        (root / pid).mkdir()
        with open(root / pid / "participant.json", "w", encoding="utf-8") as f:
            json.dump(dict(id=pid, created_utc=datetime.now(timezone.utc).isoformat(timespec="seconds")), f)
    return pid


def tidy_pid(text):
    """What somebody typed ("p7 k4", "P007-K4") -> how that ID is written, or None if it is not an ID."""
    m = re.match(r"^P?0*(\d{1,6})([A-Z2-9]{6}|[A-Z2-9]{2})$", re.sub(r"[^A-Z0-9]", "", str(text or "")[:40].upper()))
    if not m:
        return None
    pid = f"P{int(m[1]):03d}-{m[2]}"
    return pid


def known_participant(text):
    pid = tidy_pid(text)
    if pid and (Path(ARGS.out) / pid).is_dir():
        return pid
    typed, root = plain_id(text), Path(ARGS.out)        # an ID somebody chose, with or without the added part
    found = [p.name for p in root.iterdir() if p.is_dir() and PID_RE.match(p.name)
             and (typed == plain_id(p.name) or (typed == p.name.split("-")[0] and len(p.name.split("-")[1]) == 6))] if typed and root.is_dir() else []
    return found[0] if len(found) == 1 else None


def rated(pid, vset):
    """Videos this participant has finished."""
    out = set()
    for p in (Path(ARGS.out) / pid / vset).glob("*.json"):
        try:
            with open(p, encoding="utf-8") as f:
                if json.load(f).get("status") == "done":
                    out.add(p.stem + ".mp4")
        except (OSError, ValueError):
            pass
    return out


_rated = {}         # (pid, set) -> finished videos; filled when a participant joins, updated on save


def rated_cached(pid, vset):
    k = (pid, vset)
    if k not in _rated:
        _rated[k] = rated(pid, vset)
    return _rated[k]


def n_rated(pid, vset):
    return len(rated_cached(pid, vset) & set(study_videos()))


def study_pids(j):
    pids = j.get("pids")
    if check(j.get("set")) not in SLIDER_SETS or not isinstance(pids, list):
        abort(400, "Bad study request.")
    for p in pids:
        if not isinstance(p, str) or not PID_RE.match(p) or not (Path(ARGS.out) / p).is_dir():
            abort(400, "Unknown participant.")
    if ONLINE and pids != [g.pid]:
        abort(403, "Only your own ratings.")
    return pids


def next_videos(pids, vset, skip=()):
    """What these participants still have to rate, in the order it will be played."""
    vids = shuffled([v for v in list_videos(vset) if v not in skip], pids)
    need = {v: sum(v not in rated_cached(p, vset) for p in pids) for v in vids}
    return sorted((v for v in vids if need[v]), key=lambda v: -need[v])     # stable: keeps the random order


def shuffled(vids, pids):
    """Random order that belongs to this participant (or this group sharing a screen). It follows from
    the ID, so it is the same after a restart, and videos added later do not reshuffle the others."""
    who = "+".join(sorted(pids))
    return sorted(vids, key=lambda v: hashlib.sha256(f"{who}|{v}".encode()).digest())


@app.post("/api/study/next")
def study_next():
    """The video to play for the participants who are here now: the one most of them still need,
    in their random order. `current` is kept as long as somebody present needs it."""
    j = request.get_json(silent=True) or {}
    pids, vset = study_pids(j), j["set"]
    skip = {str(v) for v in (j.get("skip") or [])[:1000]}
    todo = next_videos(pids, vset, skip)
    video = j.get("current") if j.get("current") in todo else todo[0] if todo else None
    after = next((v for v in todo if v != video), None)         # can already be loaded
    if ONLINE:
        ONLINE.hand_out(g.pid, video, after)
    if BOX and video:
        BOX.ahead([Path(v).stem for v in [video] + [v for v in todo if v != video]])
    return jsonify(video=video, after=after, total=len(study_videos()),
                   rated=[p for p in pids if video and video in rated_cached(p, vset)])


@app.post("/api/study/save")
def study_save():
    """One participant's recording of one video."""
    j = request.get_json(silent=True) or {}
    j["pids"] = [j.get("pid")]
    pid, vset, video, trace = study_pids(j)[0], j["set"], j.get("video"), j.get("trace")
    if not isinstance(trace, dict):
        abort(400, "No recording.")
    if ONLINE:
        ONLINE.check_save(pid, vset, video, j)
        trace = j["trace"]
    src = video_path(vset, video)
    m = study_meta(vset, video)
    ann = blank(pid, vset, video)
    ann.update(status="done", hazard_trace=trace, updated_utc=datetime.now(timezone.utc).isoformat(timespec="seconds"),
               video_file=dict(name=src.name, modified_utc=datetime.fromtimestamp(src.stat().st_mtime, timezone.utc).isoformat(timespec="seconds"),
                               bytes=src.stat().st_size))
    if KIT:
        ann["kit"] = KIT
    probs = validate(ann, m["num_frames"], vset)
    if probs:
        abort(400, " ".join(probs))
    p = ann_path(pid, vset, video)
    ann["order_index"] = len(rated(pid, vset) - {video}) + 1    # this was the participant's n-th video
    if p.exists():
        if not j.get("replace"):
            abort(409, f"{pid} has already rated {video}.")
        with open(p, encoding="utf-8") as f:                    # a redo keeps its original place
            ann["order_index"] = json.load(f).get("order_index", ann["order_index"])
        old = Path(ARGS.out) / "_replaced" / pid / vset / f"{p.stem}_{datetime.now():%Y%m%d_%H%M%S_%f}.json"
        old.parent.mkdir(parents=True, exist_ok=True)
        os.replace(p, old)              # a re-recording never destroys the first one
    save_ann(pid, vset, video, finalize(ann, m))
    rated_cached(pid, vset).add(video)
    return jsonify(ok=True)


@app.get("/api/study/export")
def study_export():
    root = Path(ARGS.out)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        people = sorted(p for p in root.iterdir() if PID_RE.match(p.name))
        for d in people:
            for p in sorted(d.rglob("*.json")):
                z.write(p, p.relative_to(root))
    buf.seek(0)
    who = people[0].name if DOWNLOAD and len(people) == 1 else "all"
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name=f"hazard_ratings_{who}_{datetime.now():%Y%m%d_%H%M}.zip")


def backup():
    """A zip of all ratings (and logins) next to the annotations folder: at most one a day, only if
    something changed, the newest 30 are kept."""
    root = Path(ARGS.out)
    to = root.parent / (root.name + "_backups")
    files = [p for p in root.rglob("*.json") if p.is_file()]
    if not files:
        return None
    old = sorted(to.glob("ratings_*.zip"))
    if old:
        t = old[-1].stat().st_mtime
        if time.time() - t < 86000 or max(p.stat().st_mtime for p in files) < t:
            return None
    to.mkdir(mode=0o700, exist_ok=True)
    z = to / f"ratings_{datetime.now():%Y%m%d_%H%M}.zip"
    tmp = z.with_suffix(f".{os.getpid()}.tmp")
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600), "wb") as f:
        with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED) as out:
            for p in files:
                out.write(p, p.relative_to(root))
    with zipfile.ZipFile(tmp) as c:
        if c.testzip() or len(c.namelist()) != len(files):
            raise IOError("the backup file is damaged")
    os.replace(tmp, z)
    for p in old[:-29]:
        p.unlink()
    return z


def backup_loop():
    while True:
        try:
            z = backup()
            if z:
                print(f"  Backup  : {z}", flush=True)
        except Exception as e:
            print(f"  WARNING : the backup failed: {e}", flush=True)
        time.sleep(1800)


# ---------------------------------------------------------------- phone slider
# The screen page and the phone pages never talk directly: all poll this server. One screen = one
# pairing code; any number of phones can join it, each as its own participant.
#   phone  -> POST /api/phone/<code>/join   {new | id, dev}               <- participant ID
#   phone  -> POST /api/phone/<code>/value  {id, dev, v: 0-100, samples}  (~10x/s)  <- screen state
#   phone  -> POST /api/phone/<code>/leave  {id, dev}
#   screen -> POST /api/phone/<code>/desk   {state, since: {id: n}}       (~25x/s)  <- every phone's samples
# Timestamps: the phone stamps every slider change with its own clock and all pages estimate their
# offset to this server's clock from the request round trips (NTP-style, minimum-RTT exchange).
# Samples are stored in server-clock ms; the screen logs when each frame was shown (server clock) and
# matches each frame to the slider value at that moment, which removes the network/polling delay.
# Only the phone page and these phone endpoints are reachable from other devices.
PHONE = {}
PHONE_LOCK = threading.Lock()
CODE_RE = re.compile(r"^([A-Z0-9]{6}|[A-Z0-9]{24})$")      # 24 online: there the code is the phone's password
PHONE_PATHS = re.compile(r"^/(phone|static/phone\.(js|css)|api/phone/[A-Z0-9]{6,24}/(value|join|leave))$")
ONLINE_S, FORGET_S = 1.5, 300       # no message for this long = disconnected / no longer in the session


def online_s():
    return 5 if ONLINE else ONLINE_S        # home and mobile connections hiccup more


@app.before_request
def only_phone_from_lan():
    if ONLINE and ONLINE.url:
        return                              # behind the public link every request is checked by online.py
    if (request.host.rsplit(":", 1)[0] not in ("127.0.0.1", "localhost", "[::1]") and request.remote_addr in ("127.0.0.1", "::1", "::ffff:127.0.0.1")) or any(
            h in request.headers for h in ("Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-Ip", "Cf-Connecting-Ip")):
        abort(403, "This version must not be opened through a tunnel or proxy. Use run_online.sh.")
    if request.remote_addr not in ("127.0.0.1", "::1", "::ffff:127.0.0.1") and not PHONE_PATHS.match(request.path):
        abort(403, "Only the phone slider page is available from other devices.")


def drop_screens(pid, but=None):
    with PHONE_LOCK:
        for c in [c for c, s in PHONE.items() if s.get("owner") == pid and c != but]:
            del PHONE[c]


def phone_session(code, create=False):
    if not CODE_RE.match(code or "") or (ONLINE and len(code) != 24):
        abort(404, "Unknown pairing code. Scan the QR code on the screen again.")
    with PHONE_LOCK:
        s = PHONE.get(code)
        if s is None and create:
            if ONLINE and any(o["owner"] == g.pid for o in PHONE.values()):
                abort(410, "The study is open in another window.")
            s = PHONE[code] = dict(code=code, cmds=[], desk={}, desk_t=0.0, people={})
            if ONLINE:
                s.update(owner=g.pid, gen=ONLINE.logins.gen(g.pid))
        if s is not None and ONLINE and (ONLINE.logins.gen(s["owner"]) != s["gen"] or (create and s["owner"] != g.pid)):
            s = None
        if s is None:
            abort(404, "Unknown pairing code. Scan the QR code on the screen again.")
        return s


@app.post("/api/phone/<code>/join")
def phone_join(code):
    s = phone_session(code)
    j = request.get_json(silent=True) or {}
    dev = str(j.get("dev") or "")[:40]
    if not dev:
        abort(400, "Reload this page.")
    pid = s["owner"] if ONLINE else new_participant(j.get("name")) if j.get("new") else known_participant(j.get("id"))
    if pid is None:
        abort(400, "There is no participant with this ID. Check it and try again.")
    now = time.time()
    with PHONE_LOCK:
        for o in PHONE.values():        # one ID = one phone, on one screen
            q = o["people"].get(pid)
            if q and q["dev"] != dev and now - q["phone_t"] < 5:
                abort(409, f"{pid} is being used on another phone right now.")
        for o in PHONE.values():
            if o is not s:
                o["people"].pop(pid, None)
        q = s["people"].get(pid)
        if q is None:
            s["people"][pid] = q = dict(id=pid, value=None, value_t=0.0, rtt=None, boot=None, ack=0,
                                        sync_rtt=None, samples=[], base=0, upto=0, key=uuid.uuid4().hex[:8])
        q.update(dev=dev, phone_t=now)
    for vset in SLIDER_SETS:            # re-read from disk, files may have been changed by hand
        _rated[(pid, vset)] = rated(pid, vset)
    return jsonify(id=pid)


@app.post("/api/phone/<code>/leave")
def phone_leave(code):
    s = phone_session(code)
    j = request.get_json(silent=True) or {}
    with PHONE_LOCK:
        q = s["people"].get(j.get("id"))
        if q and q["dev"] == j.get("dev"):
            del s["people"][j["id"]]
    return jsonify(ok=True)


def lan_ips():
    """IPv4 addresses a phone on the same network could use to reach this computer."""
    import socket
    ips = []
    try:                                    # the interface that has the default route (sends nothing)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.254.254.254", 1))
            ips.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.append(info[4][0])
    except OSError:
        pass
    out = [ARGS.phone_ip] if ARGS.phone_ip else []
    for ip in ips:
        if not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in out:
            out.append(ip)
    return out


@app.post("/api/phone/session")
def phone_new():
    """Screen: get (or re-create after a restart) a pairing code and the phone URLs."""
    j = request.get_json(silent=True) or {}
    code = j.get("code") if CODE_RE.match(str(j.get("code") or "")) else None
    if ONLINE and (code is None or len(code) != 24 or PHONE.get(code, {}).get("owner", g.pid) != g.pid):
        code = None
    if code is None:
        import secrets
        code = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(24 if ONLINE else 6))
    if ONLINE:
        drop_screens(g.pid, but=code)       # one screen per participant: the newest one
    phone_session(code, create=True)
    port = request.host.rsplit(":", 1)[-1] if ":" in request.host else "80"
    if ONLINE and ONLINE.url:
        return jsonify(code=code, urls=[f"{ONLINE.url}/phone?c={code}"], lan=True)
    lan = ARGS.host not in ("127.0.0.1", "localhost")
    urls = [f"http://{ip}:{port}/phone?c={code}" for ip in lan_ips()] if lan else []
    return jsonify(code=code, urls=urls, lan=lan)


@app.get("/api/phone/qr")
def phone_qr():
    url = request.args.get("u", "")[:300]
    try:
        import qrcode, qrcode.image.svg
    except ImportError:
        abort(404, "QR library missing: restart the tool (run_annotator) to install it, or type the address.")
    img = qrcode.make(url, image_factory=qrcode.image.svg.SvgPathFillImage, box_size=10, border=2)
    return Response(img.to_string(), mimetype="image/svg+xml")


@app.post("/api/phone/<code>/value")
def phone_value(code):
    s = phone_session(code)
    j = request.get_json(silent=True) or {}
    now = time.time()
    num = lambda x: isinstance(x, (int, float)) and not isinstance(x, bool)
    with PHONE_LOCK:
        q = s["people"].get(j.get("id"))
        if q is None or q["dev"] != j.get("dev"):
            abort(410, "Not in this session any more.")     # the phone page joins again by itself
        if j.get("boot") != q["boot"]:          # phone page (re)loaded: its sequence numbers restart
            q["boot"], q["ack"] = j.get("boot"), 0
        off = j.get("off")
        if num(off):
            if num(j.get("sync_rtt")):
                q["sync_rtt"] = round(float(j["sync_rtt"]), 1)
            for smp in (j.get("samples") or [])[:5000]:
                if (isinstance(smp, list) and len(smp) == 3 and all(num(x) for x in smp)
                        and smp[0] > q["ack"] and 0 <= smp[2] <= 100):
                    q["samples"].append([round(smp[1] + off, 1), float(smp[2]), round(now * 1000, 1)])
                    q["ack"] = smp[0]
            if len(q["samples"]) > 20000:       # screen page closed for a long time
                drop = len(q["samples"]) - 20000
                del q["samples"][:drop]; q["base"] += drop
            if num(j.get("t")):
                q["upto"] = j["t"] + off        # every movement before this moment has arrived
        v = j.get("v")
        if num(v) and 0 <= v <= 100:
            q["value"], q["value_t"] = round(float(v), 1), now
        if num(j.get("rtt")):
            q["rtt"] = round(float(j["rtt"]), 1)
        q["phone_t"] = now
        online = [p for p in s["people"].values() if now - p["phone_t"] < online_s()]
        solo = len(online) == 1                 # with several phones only the screen controls the video
        if solo and j.get("cmd") in ("toggle", "redo"):
            s["cmds"].append(j["cmd"])
        desk, desk_age, ack = dict(s["desk"]), now - s["desk_t"], q["ack"]
    vset = desk.get("set")
    me = dict(done=n_rated(q["id"], vset), total=len(study_videos())) if vset in SLIDER_SETS else {}
    return jsonify(desk=desk, desk_online=desk_age < 2.0, solo=solo, me=me, ack=ack, ts=time.time() * 1000)


@app.post("/api/phone/<code>/desk")
def phone_desk(code):
    s = phone_session(code, create=True)        # survives a server restart with the same code
    j = request.get_json(silent=True) or {}
    now = time.time()
    seen = j.get("since") if isinstance(j.get("since"), dict) else {}
    out = []
    with PHONE_LOCK:
        s["desk"], s["desk_t"] = j.get("state") or {}, now
        cmds, s["cmds"] = s["cmds"], []
        for pid in [k for k, q in s["people"].items() if now - q["phone_t"] > FORGET_S]:
            del s["people"][pid]
        for q in s["people"].values():
            since = seen.get(q["key"])          # samples the screen already has can be dropped
            if isinstance(since, int) and since > q["base"]:
                k = min(since - q["base"], len(q["samples"]))
                del q["samples"][:k]; q["base"] += k
            out.append(dict(id=q["id"], key=q["key"], value=q["value"], rtt=q["rtt"], sync_rtt=q["sync_rtt"],
                            online=q["value"] is not None and now - q["phone_t"] < online_s(), upto=q["upto"],
                            samples=list(q["samples"]), next=q["base"] + len(q["samples"])))
    vset = s["desk"].get("set")
    for q in out:
        q["done"] = n_rated(q["id"], vset) if vset in SLIDER_SETS else 0
    return jsonify(phones=out, cmds=cmds, total=len(study_videos()), ts=time.time() * 1000)


@app.get("/phone")
def phone_page():
    return send_from_directory(HERE / "static", "phone.html")


# ---------------------------------------------------------------- tracking jobs
JOBS = {}


class Job:
    def __init__(self, vf, start, box, stop, step):
        self.id = uuid.uuid4().hex[:12]
        self.vf, self.start, self.box, self.stop, self.step = vf, start, box, stop, step
        self.boxes = {}             # frame -> [x,y,w,h] in ORIGINAL pixel coords
        self.lost_at = None
        self.done = False
        self.error = None
        self.cancel = threading.Event()
        self.t0 = time.time()

    def run(self):
        s = self.vf.scale
        try:
            work_box = [v * s for v in self.box]

            def emit(i, b):
                if b is None:
                    self.lost_at = i
                else:
                    self.boxes[i] = [round(v / s, 1) for v in b]

            TRACKER.track(self.vf, self.start, work_box, self.stop, self.step, self.cancel, emit)
        except Exception as e:     # report to UI instead of dying silently
            import traceback; traceback.print_exc()
            self.error = f"{type(e).__name__}: {e}"
        self.done = True


@app.post("/api/track")
def track_start():
    j = request.get_json(silent=True) or {}
    try:
        vset, video, start, stop = j["set"], j["video"], int(j["start"]), int(j["stop"])
        box = [float(v) for v in j["box"]]
        assert len(box) == 4 and box[2] > 0 and box[3] > 0
    except Exception:
        abort(400, "Bad tracking request (need set, video, start, stop, box=[x,y,w,h]).")
    vf = frames(vset, video)
    if not 0 <= start < vf.n:
        abort(400, "Start frame out of range.")
    step = 1 if stop >= start else -1
    stop = max(0, min(vf.n - 1, stop))
    job = Job(vf, start, box, stop, step)
    JOBS[job.id] = job
    threading.Thread(target=job.run, daemon=True).start()
    return jsonify(job=job.id, backend=TRACKER.name)


@app.get("/api/track/<jid>")
def track_poll(jid):
    job = JOBS.get(jid) or abort(404)
    boxes = dict(job.boxes)
    return jsonify(done=job.done, error=job.error, lost_at=job.lost_at,
                   boxes={str(k): v for k, v in boxes.items()},
                   progress=len(boxes) / max(1, abs(job.stop - job.start) + 1))


@app.post("/api/track/<jid>/cancel")
def track_cancel(jid):
    job = JOBS.get(jid) or abort(404)
    job.cancel.set()
    return jsonify(ok=True)


# ---------------------------------------------------------------- main
def main():
    global ARGS, TRACKER, ONLINE, BOX
    ap = argparse.ArgumentParser()
    ap.add_argument("--videos-root", default=str(PKG), help="folder containing Videos_A, Videos_B")
    ap.add_argument("--out", default=str(PKG / "annotations"), help="where annotations are written")
    ap.add_argument("--study-root", default=str(PKG / "study" if (PKG / "study").is_dir() else PKG.parent / "results" / "object_select"),
                    help="object picker output: the finished videos shown in the phone-slider study")
    ap.add_argument("--break-every", type=float, default=20, help="minutes between break reminders in the study (0 = none)")
    ap.add_argument("--tracker", default="auto", choices=["auto", "sam2", "vit"])
    # 0.0.0.0 so the phone slider page can be opened from a phone on the same Wi-Fi;
    # other devices can reach only that page (see only_phone_from_lan). --host 127.0.0.1 = laptop only.
    ap.add_argument("--host", default="0.0.0.0")
    # not 5000: macOS AirPlay Receiver owns port 5000 on most Macs
    ap.add_argument("--phone-ip", default="", help="address phones should use (e.g. the Windows Wi-Fi IP when running in WSL)")
    ap.add_argument("--port", type=int, default=8765, help="first port to try; the next free one is used if busy")
    ap.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    ap.add_argument("--online", action="store_true", help="participants log in with ID and password (see ONLINE.md)")
    ap.add_argument("--public-url", default="", help="with --online: the https address of the tunnel; without it only a local test")
    ARGS = ap.parse_args()
    if ARGS.online or ARGS.public_url:
        return main_online()
    if (PKG / "videos.json").is_file():
        import box
        ARGS.study_root = str(PKG / "study")
        BOX = box.Store(PKG / "videos.json", ARGS.study_root)
    threading.Thread(target=backup_loop, daemon=True).start()
    TRACKER = trackers.make(ARGS.tracker, HERE / "models")
    port = free_port(ARGS.host, ARGS.port)
    url = f"http://{'127.0.0.1' if ARGS.host == '0.0.0.0' else ARGS.host}:{port}"
    print(f"\n  Tracker : {TRACKER.describe()['label']}")
    print(f"  Videos  : {ARGS.videos_root}  ({', '.join(video_sets()) or 'NO Videos_* folders found'})")
    print(f"  Study   : {ARGS.study_root}  ({len(study_videos())} finished videos)")
    print(f"  Saving  : {ARGS.out}")
    if ARGS.host not in ("127.0.0.1", "localhost"):
        ips = lan_ips()
        print(f"  Phone   : {', '.join(f'http://{ip}:{port}/phone' for ip in ips) or 'no network address found'}"
              "  (scan the QR code in the tool instead)")
    print(f"\n  ==> Open {url} in your browser.  Keep this window open while annotating.\n")
    if not ARGS.no_browser:
        import webbrowser
        threading.Timer(1.5, lambda: webbrowser.open(url)).start()   # after the server is up
    app.run(host=ARGS.host, port=port, threaded=True, debug=False)


def main_online():
    global ONLINE
    import logging, sys, online, waitress
    logging.getLogger("waitress.queue").setLevel(logging.ERROR)     # short queues are normal
    url = ARGS.public_url.rstrip("/")
    if url and not re.match(r"^https://[A-Za-z0-9.\-]+(:\d+)?$", url):
        raise SystemExit("--public-url must look like https://name.example.ts.net")
    ARGS.host = "127.0.0.1" if url else "0.0.0.0"       # online only the tunnel on this computer can connect
    ONLINE = online.Online(sys.modules[__name__], url)
    port = ARGS.port if ARGS.port != 8765 else 8766
    import socket
    with socket.socket() as s:                          # a fixed port: the tunnel points to it
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((ARGS.host, port))
        except OSError:
            raise SystemExit(f"Port {port} is in use. Is the online study already running?")
    print(f"\n  Study   : {len(study_videos())} finished videos   Logins: {len(ONLINE.logins.read())} (bash participants.sh add 10)")
    print(f"  Saving  : {ARGS.out}")
    print(f"  ONLINE at {url}  (as soon as the tunnel to port {port} is on)" if url else
          f"  LOCAL TEST, not online: open http://localhost:{port}; phones on the same Wi-Fi can connect.")
    print("  Preparing the clips in the background...\n", flush=True)
    ONLINE.prepare()
    threading.Thread(target=backup_loop, daemon=True).start()
    waitress.serve(app, host=ARGS.host, port=port, threads=32, ident=None, connection_limit=400, max_request_body_size=online.MAX_BODY)


def free_port(host, start):
    import socket
    for port in range(start, start + 20):
        with socket.socket() as s:
            try:
                s.bind((host, port))
                return port
            except OSError:
                continue
    raise SystemExit(f"No free port between {start} and {start + 19}; use --port.")


if __name__ == "__main__":
    main()
