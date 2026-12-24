"use strict";
/* Hazard Annotator front end.
   Box coordinates are stored in ORIGINAL video pixels: {x,y,w,h,src}
   src: "manual" (drawn by annotator, authoritative keyframe) | "track" | "interp" | "absent" */

const $ = (s) => document.querySelector(s);
const COLORS = ["#ff6b6b", "#4dabf7", "#51cf66", "#fcc419", "#cc5de8", "#ff922b", "#22b8cf", "#f06595", "#94d82d", "#845ef7"];
const S = {
  cfg: null, user: null, set: null, videos: [], video: null, meta: null, ann: null,
  cur: 0, sel: null, playing: false, imgs: new Map(), undo: [], redo: [],
  saveTimer: null, saving: false, job: null, drag: null,
  level: "immediate", hold: null,   // first (live) pass: active level, hazard being held
  ph: null, rec: null,              // Test set: phones, slider recording in progress
};

// ------------------------------------------------------------------ helpers
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await r.json(); } catch (e) { }
  if (!r.ok && r.status !== 409) throw Object.assign(new Error((data && data.description) || `${r.status} ${r.statusText}`), { status: r.status });
  return { status: r.status, data };
}
function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hz = (id) => S.ann && S.ann.hazards.find((h) => h.id === id);
const selHz = () => hz(S.sel);
const colorOf = (h) => COLORS[(parseInt(h.id.slice(1)) - 1) % COLORS.length];
const classLabel = (k) => (S.cfg.classes.find((c) => c.key === k) || { label: k || "— choose type —" }).label;
const enc = encodeURIComponent;
const lvlOf = (k) => S.cfg.levels.find((l) => l.key === k);
const lvlShort = (h) => (lvlOf(h.level) || { short: "?" }).short;
const needsBoxes = (h) => !(lvlOf(h.level) || {}).box_optional;   // imaginative: boxes optional
const whole = () => !!(S.cfg && S.set && S.cfg.whole_video_sets.includes(S.set));   // one label per video
const slider = () => !!(S.cfg && S.set && (S.cfg.slider_sets || []).includes(S.set));  // phone slider, forward only
const LVL_KEYS = { immediate: "N", latent: "L", latent_imaginative: "Shift+L" };

// ------------------------------------------------------------------ login
async function init() {
  S.cfg = (await api("GET", "/api/config")).data;
  document.body.classList.toggle("online", online());
  if (online()) return initOnline();
  $("#login-set").innerHTML = S.cfg.sets.map((s) => `<option>${s}</option>`).join("");
  const last = JSON.parse(localStorage.getItem("hz_login") || "{}");
  if (last.name) $("#login-name").value = last.name;
  if (last.set && S.cfg.sets.includes(last.set)) $("#login-set").value = last.set;
  $("#tracker-label").textContent = "Tracker: " + S.cfg.tracker.label;
  $("#login-btn").onclick = login;
  $("#login-name").onkeydown = (e) => { if (e.key === "Enter") login(); };   // NB: must not return false (would swallow keystrokes)
  const kind = () => {          // the phone study needs no name: every participant gets an ID on their phone
    const st = (S.cfg.slider_sets || []).includes($("#login-set").value);
    $("#login-name-row").hidden = $("#login-note").hidden = st; $("#login-study").hidden = !st;
    $("#login-btn").textContent = st ? "Open the study screen" : "Start annotating";
  };
  $("#login-set").onchange = kind; kind();
  $("#login-name").focus();
  if (S.cfg.download) {       // only the phone study: no choice of video set, no internal names
    document.title = $("#login h1").textContent = "Hazard study"; $("#login-set-row").hidden = true;
    $("#btn-logout").title = "Back to the first page";
    // a kit somebody downloaded: the ratings go back as a zip
    $("#btn-export").textContent = "⤓ Save my ratings to send";
    document.querySelectorAll(".send-link").forEach((a) => { a.hidden = !S.cfg.upload_url; a.href = S.cfg.upload_url || "#"; });
    document.querySelectorAll(".only-download").forEach((x) => (x.hidden = false));
  }
}
async function login() {
  $("#login-err").textContent = "";
  try {
    S.set = $("#login-set").value;
    if (slider()) {
      localStorage.setItem("hz_login", JSON.stringify({ name: $("#login-name").value, set: S.set }));
      $("#login").hidden = true; $("#app").hidden = false;
      document.body.classList.add("slider");
      if (!localStorage.getItem("hz_help_seen_slider")) { $("#help").hidden = false; localStorage.setItem("hz_help_seen_slider", "1"); }
      return startPhone();
    }
    const r = await api("POST", "/api/login", { name: $("#login-name").value });
    S.user = r.data.user;
    localStorage.setItem("hz_login", JSON.stringify({ name: S.user, set: S.set }));
    $("#user-label").textContent = `${S.user} · ${S.set}`;
    $("#login").hidden = true; $("#app").hidden = false;
    document.body.classList.toggle("whole", whole());
    await refreshList();
    const resume = localStorage.getItem(`hz_last_${S.user}_${S.set}`);
    const first = S.videos.find((v) => v.video === resume) || S.videos.find((v) => v.status !== "done") || S.videos[0];
    const seen = "hz_help_seen";
    if (!localStorage.getItem(seen)) { $("#help").hidden = false; localStorage.setItem(seen, "1"); }
    if (first) await openVideo(first.video);
  } catch (e) { $("#login-err").textContent = e.message; }
}
// the password-protected version for participants at home (run_online.sh)
const online = () => !!(S.cfg && S.cfg.online);
function initOnline() {
  $("#login h1").textContent = "Hazard study"; $("#login-local").hidden = true; $("#login-online").hidden = false;
  const go = () => {
    S.set = S.cfg.slider_sets[0];
    $("#login").hidden = true; $("#app").hidden = false;
    document.body.classList.add("slider");
    $("#user-label").textContent = S.user;
    $("#btn-logout").textContent = "Log out"; $("#btn-logout").title = "";
    if (!localStorage.getItem("hz_help_seen_slider")) { $("#help").hidden = false; localStorage.setItem("hz_help_seen_slider", "1"); }
    startPhone();
  };
  if (S.cfg.user) { S.user = S.cfg.user; return go(); }
  $("#on-form").onsubmit = async (e) => {
    e.preventDefault(); $("#on-err").textContent = ""; $("#on-btn").disabled = true;
    try {
      S.user = (await api("POST", "/api/online/login", { id: $("#on-id").value, password: $("#on-pw").value })).data.user;
      $("#on-pw").value = ""; go();
    } catch (err) { $("#on-err").textContent = err instanceof TypeError ? "No connection. Try again." : err.message; $("#on-pw").value = ""; $("#on-pw").focus(); }
    $("#on-btn").disabled = false;
  };
  $("#on-id").focus();
}
async function refreshList() {
  S.videos = (await api("GET", `/api/videos/${enc(S.user)}/${enc(S.set)}`)).data.videos;
  const done = S.videos.filter((v) => v.status === "done").length;
  $("#progress").textContent = `${done} / ${S.videos.length} complete`;
  const icon = { done: "✔", in_progress: "●", not_started: "○", error: "!" };
  $("#video-list").innerHTML = S.videos.map((v) =>
    `<div data-v="${v.video}" class="${v.video === S.video ? "cur" : ""}"><span>${v.video}</span>` +
    `<span class="st-${v.status}">${v.no_hazard ? ((S.cfg.no_hazard_types || []).find((t) => t.key === v.no_hazard_type) || { short: "NONE" }).short + " " : ""}${(v.video_labels || []).map((l) => (lvlOf(l) || { short: "?" }).short).join("+")}${(v.video_labels || []).length ? " " : ""}${v.n_hazards ? v.n_hazards + " hz " : ""}${icon[v.status] || ""}</span></div>`).join("");
  $("#video-list").querySelectorAll("div").forEach((d) => (d.onclick = () => { $("#video-list").hidden = true; openVideo(d.dataset.v); }));
}

// ------------------------------------------------------------------ video
async function openVideo(name) {
  await flushSave();
  stopPlay(); cancelTrack();
  if (S.hold) endHold();
  S.video = name; S.meta = null; S.ann = null; S.imgs = new Map(); S.undo = []; S.redo = []; S.sel = null; S.cur = 0;
  localStorage.setItem(`hz_last_${S.user}_${S.set}`, name);
  $("#video-title").textContent = name; $("#loading").hidden = false; $("#problems").innerHTML = "";
  const [m, a] = await Promise.all([
    api("GET", `/api/meta/${enc(S.set)}/${enc(name)}`), api("GET", `/api/ann/${enc(S.user)}/${enc(S.set)}/${enc(name)}`)]);
  if (S.video !== name) return;
  S.meta = m.data; S.ann = a.data;
  S.ann.hazards = S.ann.hazards || [];
  for (const h of S.ann.hazards) if (h.level === undefined) h.level = "immediate";
  // videos annotated before the live pass existed count as already passed
  if (S.ann.live_pass_done === undefined && !whole()) S.ann.live_pass_done = !!(S.ann.hazards.length || S.ann.no_hazard || S.ann.status === "done");
  S.hold = null;
  if (whole()) {   // multi-select categories; older files had a single video_label
    if (!Array.isArray(S.ann.video_labels)) S.ann.video_labels = S.ann.video_label ? [S.ann.video_label] : [];
    delete S.ann.video_label;
    if (!Array.isArray(S.ann.video_types)) S.ann.video_types = [];
    if (S.ann.video_other_label === undefined) S.ann.video_other_label = "";
  }
  const cv = $("#canvas"); cv.width = S.meta.work_width; cv.height = S.meta.work_height;
  $("#loading").hidden = true;
  if (S.ann.hazards.length) S.sel = S.ann.hazards[0].id;
  renderPanel(); seek(0); refreshList();
}
function imgFor(i) {
  let im = S.imgs.get(i);
  if (!im) {
    im = new Image(); im.decoding = "async";
    im.onload = () => { if (i === S.cur) draw(); };
    im.src = `/api/frame/${enc(S.set)}/${enc(S.video)}/${i}`;
    S.imgs.set(i, im);
  }
  return im;
}
function prefetch(from, n = 30) { for (let i = from; i < Math.min(S.meta.num_frames, from + n); i++) imgFor(i); }
function seek(i) {
  if (!S.meta) return;
  S.cur = clamp(Math.round(i), 0, S.meta.num_frames - 1);
  if (!online()) { imgFor(S.cur); prefetch(S.cur + 1, S.playing ? 45 : 8); }
  if (S.hold) { const h = hz(S.hold); if (h) h.end = Math.max(h.onset, S.cur); }
  if (S.rec && S.playing && !S.rec.done) recordFrame();
  draw(); drawTimeline(); updateInfo(); if (liveLocked()) renderLiveBar();
}
function updateInfo() {
  const t = (S.cur / S.meta.fps).toFixed(2);
  $("#frame-info").textContent = `frame ${S.cur} / ${S.meta.num_frames - 1}   ${t}s`;
  const h = selHz(); let hint = "";
  if (h) {
    const b = h.boxes[S.cur];
    const inside = h.onset != null && S.cur >= h.onset && (h.end == null || S.cur <= h.end);
    if (!b && inside && !needsBoxes(h)) hint = `${h.id}: imaginative hazard, box optional`;
    else if (!b && inside) hint = `${h.id}: no box on this frame — draw one, track (T) or mark not visible (V)`;
    else if (b && b.src === "absent") hint = `${h.id}: marked not visible`;
    else if (b) hint = `${h.id}: ${({ manual: "drawn box", track: "auto-tracked box", interp: "interpolated box" })[b.src]}`;
  } else if (slider()) hint = "";
  else if (whole()) hint = "Label the whole video: N / 1 immediate · L / 2 latent happening · Shift+L / 3 latent imaginative · 4 no hazard: normal · 5 no hazard: hazard background";
  else if (!S.ann.no_hazard) hint = "Add a hazard starting at this frame: N immediate · L latent · Shift+L latent imaginative";
  $("#hint").textContent = hint;
}
function play() {
  if (S.playing) return stopPlay();
  S.playing = true; $("#b-play").textContent = "⏸";
  if (online()) return playClip();
  let last = performance.now(), acc = 0;
  const tick = (now) => {
    if (!S.playing) return;
    const spf = 1000 / (S.meta.fps * parseFloat($("#speed").value));
    acc += now - last; last = now;
    if (acc >= spf) {
      const nxt = S.cur + 1;
      if (nxt >= S.meta.num_frames) { stopPlay(); if (liveLocked()) finishLivePass(); if (S.rec && !S.rec.done) finishRecording(); return; }
      const im = imgFor(nxt);
      if (im.complete) { acc = Math.min(acc - spf, spf); seek(nxt); }   // wait for frame if not loaded
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function stopPlay() { S.playing = false; if (S.clip) S.clip.pause(); $("#b-play").textContent = "▶"; if (liveLocked()) renderLiveBar(); if (slider()) renderSlider(); }

// Online, the browser plays a compact clip that was loaded completely before (no stutter on slow
// connections). Its frames are the same and are numbered the same: frame = time × fps.
function playClip() {
  const v = S.clip, n = S.meta.num_frames, turn = (playClip.turn = (playClip.turn || 0) + 1);
  const at = (t) => clamp(Math.round(t * S.meta.fps), 0, n - 1);
  const show = (t) => { if (S.clip === v && S.playing && at(t) >= S.cur) seek(at(t)); };
  const next = () => {
    if (S.clip !== v || !S.playing || turn !== playClip.turn) return;
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now, m) => { show(m.mediaTime); next(); });
    else requestAnimationFrame(() => { show(Math.max(0, v.currentTime - 0.5 / S.meta.fps)); next(); });
  };
  v.onended = () => {
    if (S.clip !== v || !S.playing) return;
    seek(n - 1); stopPlay(); if (S.rec && !S.rec.done) finishRecording();
  };
  next();
  v.play().catch((e) => { if (S.clip === v && S.playing) { stopPlay(); toast(e.name === "NotAllowedError" ? "Press Start on this screen once." : "The video could not be played: " + e.message, 7000); } });
}
const CLIPS = new Map();            // name → promise of the loaded clip (current and next one)
function loadClip(name, onPart) {
  let c = CLIPS.get(name);
  if (!c) {
    c = { on: null };
    c.p = (async () => {
      const r = await fetch(`/api/online/video/${enc(name)}`);
      if (!r.ok) throw Object.assign(new Error(`error ${r.status}`), { status: r.status });
      const size = +r.headers.get("Content-Length") || 0, rd = r.body.getReader(), parts = [];
      for (let got = 0; ;) {
        const x = await rd.read();
        if (x.done) { if (size && got < size) throw new Error("connection lost"); break; }
        parts.push(x.value); got += x.value.length;
        if (c.on && size) c.on(Math.round((100 * got) / size));
      }
      return URL.createObjectURL(new Blob(parts, { type: "video/mp4" }));
    })();
    c.p.catch(() => { if (CLIPS.get(name) === c) CLIPS.delete(name); });
    CLIPS.set(name, c);
  }
  if (onPart) c.on = onPart;
  return c.p;
}
async function openClip(name) {
  const url = await loadClip(name, (p) => { if (S.video === name && !S.meta) $("#loading").textContent = `Loading video… ${p}%`; });
  const v = document.createElement("video");
  v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
  await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(Object.assign(new Error("this browser cannot play it"), { final: true })); setTimeout(() => no(new Error("timeout")), 20000); });
  for (const [k, c] of CLIPS) if (k !== name && k !== S.after && !(S.lastRun && k === S.lastRun.video)) { CLIPS.delete(k); c.p.then(URL.revokeObjectURL, () => 0); }
  return v;
}

// ------------------------------------------------------------------ first (live) pass
// Forward-only: the video plays, the annotator holds Space while a hazard is present.
// Seeking, boxes and editing unlock once the pass reaches the last frame.
const liveLocked = () => !!(S.ann && S.meta && !whole() && !slider() && !S.ann.live_pass_done);

// ------------------------------------------------------------------ whole-video label (Videos_All)
function renderWhole() {
  if (!whole() || !S.ann) return;
  const labs = S.ann.video_labels || [];
  const noh = !!S.ann.no_hazard, nht = (S.cfg.no_hazard_types || []).find((t) => t.key === S.ann.no_hazard_type);
  $("#whole-btns").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.nh ? noh && S.ann.no_hazard_type === b.dataset.nh : labs.includes(b.dataset.l)));
  $("#whole-state").innerHTML = noh ? `This video: <b>No hazard · ${nht ? nht.label : "choose Normal (4) or Hazard Background (5)"}</b>${S.ann.status === "done" ? " ✔" : ""}` : labs.length
    ? `This video: <b>${labs.map((l) => l === "latent" ? "Latent Happening" : lvlOf(l).label).join(" + ")}</b>${S.ann.status === "done" ? " ✔" : ""}`
    : "Nothing selected yet";
  const types = S.ann.video_types || [];
  $("#whole-types").innerHTML = S.cfg.classes.map((c) =>
    `<label class="${types.includes(c.key) ? "on" : ""}"><input type="checkbox" data-t="${c.key}" ${types.includes(c.key) ? "checked" : ""}> ${c.label.replace(" (describe)", "")}</label>`).join("");
  $("#whole-types").querySelectorAll("input").forEach((i) => (i.onchange = () => toggleVideoType(i.dataset.t)));
  const oth = $("#whole-other"); oth.hidden = !types.includes("other");
  if (document.activeElement !== oth) oth.value = S.ann.video_other_label || "";
  $("#whole-done").disabled = noh ? !nht : (!labs.length || !types.length);
}
function toggleVideoType(t) {        // multi-select hazard types for the whole video
  snapshot();
  const set = new Set(S.ann.video_types || []);
  set.has(t) ? set.delete(t) : set.add(t);
  S.ann.video_types = S.cfg.classes.map((c) => c.key).filter((k) => set.has(k));
  if (S.ann.status === "done" && !S.ann.video_types.length && !S.ann.no_hazard) S.ann.status = "in_progress";
  renderWhole(); scheduleSave();
  if (t === "other" && set.has("other")) setTimeout(() => $("#whole-other").focus(), 0);
}
function toggleVideoLabel(l) {       // multi-select: any combination of the three categories
  if (!S.ann) return;
  snapshot();
  const labs = new Set(S.ann.video_labels || []);
  labs.has(l) ? labs.delete(l) : labs.add(l);
  if (labs.size) { S.ann.no_hazard = false; delete S.ann.no_hazard_type; }   // a category and "No hazard" are mutually exclusive
  S.ann.video_labels = S.cfg.levels.map((x) => x.key).filter((k) => labs.has(k));   // canonical order
  if (S.ann.status === "done" && !S.ann.video_labels.length) S.ann.status = "in_progress";
  renderWhole(); scheduleSave(); refreshListSoon();
}
function toggleNoHazard(t) {        // whole video: no hazard (Normal / Hazard Background); clears the categories
  if (!S.ann) return;
  snapshot();
  if (S.ann.no_hazard && S.ann.no_hazard_type === t) {          // pressing the active one again turns it off
    S.ann.no_hazard = false; delete S.ann.no_hazard_type;
    if (S.ann.status === "done") S.ann.status = "in_progress";
  } else {
    S.ann.no_hazard = true; S.ann.no_hazard_type = t; S.ann.video_labels = [];
  }
  renderWhole(); scheduleSave(); refreshListSoon();
}
const refreshListSoon = () => { clearTimeout(refreshListSoon._t); refreshListSoon._t = setTimeout(refreshList, 600); };
async function confirmVideoLabels() {     // Enter: save as complete and open the next unlabelled video
  if (!S.ann) return;
  const noh = !!S.ann.no_hazard;
  if (noh && !(S.cfg.no_hazard_types || []).some((t) => t.key === S.ann.no_hazard_type)) return toast("No hazard: choose Normal (4) or Hazard Background (5).");
  if (!noh && !(S.ann.video_labels || []).length) return toast("Select at least one category first (N/1, L/2, Shift+L/3), or 4 / 5 for no hazard.");
  if (!noh && !(S.ann.video_types || []).length) return toast("Tick at least one hazard type.");
  if (!noh && (S.ann.video_types || []).includes("other") && !(S.ann.video_other_label || "").trim()) { $("#whole-other").focus(); return toast("Describe the 'Other' hazard type."); }
  S.ann.status = "done";
  const r = await save(); if (!r || r.status === 409) return;
  renderWhole();
  await refreshList();
  const idx = S.videos.findIndex((v) => v.video === S.video);
  const nxt = S.videos.slice(idx + 1).concat(S.videos.slice(0, idx)).find((v) => v.status !== "done");
  if (!nxt) return toast("🎉 Every video in this set has a label. Press Export to download.", 10000);
  toast(`${S.video} → ${noh ? "No hazard · " + S.cfg.no_hazard_types.find((t) => t.key === S.ann.no_hazard_type).label : S.ann.video_labels.map((l) => lvlOf(l).short).join("+") + " · " + S.ann.video_types.map(classLabel).join(", ")} ✔  Opening ${nxt.video}`);
  const cur = S.video;
  setTimeout(() => { if (S.video === cur) openVideo(nxt.video); }, 700);
}
function renderLiveBar() {
  const on = liveLocked();
  $("#livebar").hidden = !on; document.body.classList.toggle("live", on);
  if (!on) return;
  $("#live-lvls").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.l === S.level));
  $("#live-start").textContent = S.playing ? "⏸ Pause (Enter)" : S.cur > 0 ? "▶ Resume (Enter)" : "▶ Start (Enter)";
  const h = S.hold && hz(S.hold);
  $("#live-state").innerHTML = h ? `<b class="rec">● ${h.id} ${lvlOf(h.level).label}</b> from frame ${h.onset}… release Space to end`
    : `Hold <b>Space</b> while a hazard is present · level: N / L / Shift+L`;
}
function setLevel(l) { S.level = l; renderLiveBar(); }
function startHold() {
  if (S.hold || !liveLocked()) return;
  snapshot();
  const id = "H" + (S.ann.next_id || 1); S.ann.next_id = (S.ann.next_id || 1) + 1;
  S.ann.hazards.push({ id, level: S.level, class: "", other_label: "", onset: S.cur, end: S.cur, boxes: {}, from_live_pass: true });
  S.hold = id; S.sel = id;
  if (!S.playing) play();
  renderPanel(); changed(); renderLiveBar();
}
function endHold() {
  const h = S.hold && hz(S.hold); S.hold = null;
  if (h) { h.end = Math.max(h.onset, S.cur); changed(); renderPanel(); }
  renderLiveBar();
}
function finishLivePass() {
  if (S.hold) endHold();
  S.ann.live_pass_done = true;
  renderLiveBar(); renderPanel(); changed();
  const n = S.ann.hazards.filter((h) => h.from_live_pass).length;
  toast(`First pass done (${n} hazard${n === 1 ? "" : "s"} marked). Now scrub through: fix start/end, choose types, draw boxes.`, 8000);
}
function skipLivePass() {
  if (!confirm("Skip the forward-only first pass for this video and unlock scrubbing?")) return;
  S.ann.live_pass_skipped = true; stopPlay(); finishLivePass();
}
function redoLivePass() {
  if (!confirm("Redo the first pass? The video restarts from frame 0 and seeking is locked again. Existing hazards are kept.")) return;
  snapshot(); S.ann.live_pass_done = false; stopPlay(); seek(0); renderLiveBar(); renderPanel(); changed();
}
function liveKey(e) {          // keydown while the first pass is active; returns true if handled
  const k = e.key;
  if (k === "?" ) return false;
  e.preventDefault();
  if (k === " ") { if (!e.repeat) startHold(); }
  else if (k === "Enter" || k === "p" || k === "P") { if (!e.repeat) play(); }
  else if (k === "n" || k === "N") setLevel("immediate");
  else if (k === "l") setLevel("latent");
  else if (k === "L") setLevel("latent_imaginative");
  else if (k === "Escape") stopPlay();
  else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(k)) toast("First pass is forward-only. Scrubbing unlocks after the video has played to the end.");
  return true;
}
// Space outside the first pass: tap = play/pause toggle, hold = play only while held.
// Auto-repeat keydowns are ignored (they used to toggle play/pause on every repeat → flicker).
function spaceDown() {
  if (S.playing) { stopPlay(); S.spacePlayT = null; }
  else { play(); S.spacePlayT = performance.now(); }
}
document.addEventListener("keyup", (e) => {
  if (e.key !== " ") return;
  if (S.hold) { e.preventDefault(); return endHold(); }
  if (S.spacePlayT != null) { if (performance.now() - S.spacePlayT > 350) stopPlay(); S.spacePlayT = null; }
});
window.addEventListener("blur", () => { if (S.hold) endHold(); if (S.spacePlayT != null) { stopPlay(); S.spacePlayT = null; } });   // keyup is lost if the window loses focus

// ------------------------------------------------------------------ Test set: phone hazard sliders
// One screen, any number of phones. Each phone is one participant (ID like P007-K4) and gets its own
// recording. The server collects the phones' values; this page polls it (~25x/s).
// Every slider change is timestamped on the phone; all pages sync their clocks to the server's
// (offset from the minimum-RTT round trip). This page logs when each frame is shown (server clock)
// and, when the video ends, gives every frame the slider value at that moment (values), so the
// network/polling delay is removed. values_received keeps what this page knew live (≈50–150 ms late).
// Nobody's values are ever shown on this screen: participants must not influence each other.
const IDLE_MS = 5 * 60000;          // not recording for this long counts as a break
async function startPhone() {
  if (S.ph) return;
  S.ph = { code: null, urls: [], people: new Map(), sync: [], off: null, syncRtt: null, sig: "", total: 0 };
  try {
    // per tab, so that two screens open in one browser do not share their phones
    const r = await api("POST", "/api/phone/session", { code: sessionStorage.getItem("hz_phone_code") });
    S.ph.code = r.data.code; S.ph.urls = r.data.urls;
    sessionStorage.setItem("hz_phone_code", S.ph.code);
    const sel = $("#pair-url"), saved = localStorage.getItem("hz_phone_ip");
    sel.innerHTML = S.ph.urls.map((u) => `<option>${u}</option>`).join("");
    const again = S.ph.urls.find((u) => new URL(u).hostname === saved);
    if (again) sel.value = again;
    sel.hidden = S.ph.urls.length < 2;
    sel.onchange = () => { localStorage.setItem("hz_phone_ip", new URL(sel.value).hostname); showQr(); };
    showQr();
    if (!r.data.lan) $("#pair-msg").textContent = "The tool was started with --host 127.0.0.1, so phones cannot connect. Restart it without that option.";
    else if (!S.ph.urls.length) $("#pair-msg").textContent = "This computer has no network address. Connect it to Wi-Fi (or a phone's hotspot) and reload the page.";
  } catch (e) { $("#pair-msg").textContent = "Could not set up the phone link: " + e.message; return; }
  $("#loading").hidden = false; $("#loading").textContent = "Scan the QR code with your phone to begin";
  phoneLoop();
}
function showQr() {
  const u = $("#pair-url").value || S.ph.urls[0];
  const img = $("#pair-qr");
  img.hidden = !u;
  if (!u) return;
  img.onerror = () => { img.hidden = true; $("#pair-msg").innerHTML = `QR code unavailable. On the phone, type the address:<br><code>${u}</code>`; };
  img.src = `/api/phone/qr?u=${enc(u)}`;
  $("#pair-msg").innerHTML = `or type <code>${u}</code> on the phone`;
}
const people = () => [...S.ph.people.values()];
const onlineIds = () => people().filter((p) => p.online).map((p) => p.id).sort();
const recOpen = () => !!(S.rec && !S.rec.done);             // a recording is running, paused or being saved
function deskState() {
  const st = { set: S.set, brk: !!S.brk, all_done: !!S.allDone, run: S.rec ? S.rec.pids.slice() : [], rated: S.rated || [] };
  if (S.allDone) return st;
  if (!S.ann || !S.meta) return { ...st, loading: true };   // phones cannot start anything until the video is loaded
  return { ...st, frame: S.cur, n: S.meta.num_frames, playing: S.playing, finished: !!(S.rec && S.rec.done) };
}
const clockMs = () => performance.timeOrigin + performance.now();
const serverMs = () => clockMs() + (S.ph && S.ph.off != null ? S.ph.off : 0);   // this page's clock → server clock
async function phoneLoop() {
  for (;;) {
    const t0 = performance.now(), c0 = clockMs();
    try {
      const since = Object.fromEntries(people().map((p) => [p.key, p.next]));
      const r = await fetch(`/api/phone/${S.ph.code}/desk`, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ state: deskState(), since }) });
      if (online() && [401, 404, 410].includes(r.status)) return onlineOver(r.status);
      if (!r.ok) throw new Error(r.status);
      S.ph.okT = t0;
      const d = await r.json(), c1 = clockMs();
      S.ph.sync.push({ rtt: c1 - c0, off: d.ts - (c0 + c1) / 2 });
      if (S.ph.sync.length > 40) S.ph.sync.shift();
      const best = S.ph.sync.reduce((a, b) => (b.rtt < a.rtt ? b : a));
      S.ph.off = best.off; S.ph.syncRtt = best.rtt; S.ph.total = d.total; S.ph.lost = false;
      const now = serverMs(), here = new Set();
      for (const q of d.phones) {
        here.add(q.id);
        let p = S.ph.people.get(q.id);
        if (!p || p.key !== q.key) S.ph.people.set(q.id, (p = { id: q.id, key: q.key, next: 0 }));
        const fresh = q.samples.slice(Math.max(0, q.samples.length - (q.next - p.next)));
        const tr = recOpen() && S.rec.who[q.id];
        if (tr) for (const [t, v] of fresh) { tr.samples.push([t, v]); tr.delays.push(now - t); }
        Object.assign(p, { next: q.next, value: q.value, rtt: q.rtt, syncRtt: q.sync_rtt, online: q.online, done: q.done, upto: q.upto });
      }
      for (const id of [...S.ph.people.keys()]) if (!here.has(id)) { S.ph.people.delete(id); personLeft(id); }
      for (const c of d.cmds || []) if (c === "toggle") recToggle(true); else if (c === "redo") redoLast();
    } catch (e) { if (!online() || performance.now() - (S.ph.okT || 0) > 5000) S.ph.lost = true; if (S.ph.lost) for (const p of people()) p.online = false; }
    if (recOpen() && S.playing) {
      const off = S.rec.pids.filter((id) => !isOn(id));
      if (off.length) {
        stopPlay();
        for (const id of off) S.rec.who[id].dropouts++;
        toast(S.ph.lost ? "⚠ No connection to the annotator program: video paused." : `⚠ ${off.join(", ")} disconnected: video paused. Press Start when the phone is back.`, 8000);
      }
    }
    if (!S.ph.lost && !recOpen() && !S.again && !S.waitNext) {      // somebody came or went: is this still the right video?
      const sig = onlineIds().join();
      if (sig !== S.ph.sig) { S.ph.sig = sig; if (sig) pickNext(true); }
    }
    renderSlider();
    await new Promise((res) => setTimeout(res, Math.max(0, (online() ? 120 : 40) - (performance.now() - t0))));
  }
}
function onlineOver(status) {
  stopPlay(); S.rec = null;         // an unfinished video is played again later
  $("#over-msg").textContent = status === 401 ? "Please log in again." : "The study was opened in another window or on another computer. Only one can be used at a time.";
  $("#over").hidden = false;
}
const isOn = (id) => { const p = S.ph.people.get(id); return !!(p && p.online); };
function personLeft(id) {                 // pressed "Stop for now", or was away for minutes
  if (!recOpen() || S.rec.finishing || !S.rec.who[id]) return;
  dropFromRun([id]);
}
function dropFromRun(ids) {               // unfinished recordings are not saved; the video comes back later for them
  S.rec.pids = S.rec.pids.filter((x) => !ids.includes(x));
  for (const x of ids) delete S.rec.who[x];
  if (S.rec.pids.length || S.rec.finishing) return;
  if (S.playing) stopPlay();
  S.rec = null; S.ph.sig = ""; seek(0);
}

// ---- which video
async function pickNext(keep) {
  const ids = onlineIds();
  if (!ids.length) return;
  const turn = (S.turn = (S.turn || 0) + 1);
  let d;
  try { d = (await api("POST", "/api/study/next", { set: S.set, pids: ids, skip: S.skip || [], current: keep ? S.video : null })).data; }
  catch (e) { S.ph.sig = ""; return toast("Could not get the next video: " + e.message, 6000); }
  if (turn !== S.turn || recOpen()) return;
  S.rated = d.rated; S.allDone = !d.video; S.after = d.after;
  if (S.allDone) {
    S.video = null; S.meta = null; S.ann = null; S.rec = null;
    const cv = $("#canvas"); cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
    $("#loading").hidden = false;
    $("#loading").textContent = (S.skip || []).length ? `Finished, but these videos could not be opened: ${S.skip.join(", ")}` : "🎉 Every video is rated. Thank you!" + (S.cfg.download ? " Now press “Save my ratings to send” at the top." : "");
    return;
  }
  if (keep && d.video === S.video && S.meta) return;
  await openStudy(d.video);
}
async function openStudy(name) {
  stopPlay();
  S.rec = null; S.video = name; S.meta = null; S.ann = null; S.imgs = new Map(); S.cur = 0; S.sel = null;
  $("#loading").textContent = "Loading video…"; $("#loading").hidden = false;
  if (S.clip) { S.clip.removeAttribute("src"); S.clip = null; }
  let m, clip = null;
  try {
    m = (await api("GET", `/api/meta/${enc(S.set)}/${enc(name)}`)).data; if (!m.num_frames) throw new Error("no frames");
    if (online()) clip = await openClip(name);
  } catch (e) {
    if (S.video !== name) return;
    if (e.status === 503 || (online() && !e.final && !(e.status >= 400))) {        // connection problem, not a broken video
      $("#loading").textContent = "The connection was interrupted. Trying again…";
      return setTimeout(() => { if (S.video === name && !S.meta) openStudy(name); }, 3000);
    }
    toast(`Video ${name} could not be opened (${e.message}). Going to the next one.`, 8000);
    S.skip = (S.skip || []).concat(name); S.video = null; S.again = null;
    return setTimeout(() => pickNext(false), 1000);
  }
  if (S.video !== name) return;
  S.clip = clip; S.meta = m; S.ann = { hazards: [], status: "in_progress" };
  const cv = $("#canvas"); cv.width = m.work_width; cv.height = m.work_height;
  $("#loading").hidden = true;
  seek(0); renderSlider();
  if (online() && S.after && !S.again) loadClip(S.after).catch(() => 0);
}

// ---- recording
function recToggle(fromPhone) {
  if (S.brk) return endBreak();
  if (!S.ann || !S.meta || S.waitNext || (S.rec && (S.rec.finishing || S.rec.done))) return;
  if (S.playing) { stopPlay(); if (S.rec) S.rec.pauses++; return; }
  if (!recOpen()) return startRecording();
  const off = S.rec.pids.filter((id) => !isOn(id));
  if (off.length) {
    if (off.length === S.rec.pids.length) return toast(`Waiting for ${off.join(", ")} to reconnect.`, 5000);
    if (fromPhone) return toast(`${off.join(", ")} is disconnected. Continue on this screen.`, 6000);
    if (!confirm(`${off.join(", ")} is disconnected. Continue without them?\n\nTheir rating of this video is not saved; they get the video again later.`)) return;
    dropFromRun(off.filter((id) => !isOn(id)));
    if (!recOpen()) return;
  }
  play(); recordFrame();
}
function startRecording() {
  const on = onlineIds();
  if (!on.length) return toast("Connect a phone first: scan the QR code and choose your ID.", 6000);
  const pids = S.again ? on.filter((id) => S.again.includes(id)) : on.filter((id) => !(S.rated || []).includes(id));
  if (!pids.length) return toast("Nobody here still needs this video.");
  if (pids.some((id) => S.ph.people.get(id).value !== 0)) return toast("One moment: the slider is going back to 0. Press Start again.");
  const n = S.meta.num_frames, t = serverMs(), who = {};
  for (const id of pids) who[id] = { samples: [[t, S.ph.people.get(id).value]], received: new Array(n).fill(null), delays: [], rtts: [], dropouts: 0 };
  S.rec = { pids, who, frameT: new Array(n).fill(null), pauses: 0, done: false, finishing: false, replace: !!S.again,
    t0: new Date().toISOString(), t0ms: t };
  if (!S.workT0 || clockMs() - (S.workLast || 0) > IDLE_MS) S.workT0 = clockMs();
  if (S.clip) S.clip.currentTime = 0;
  seek(0); play(); recordFrame();
}
function recordFrame() {
  const R = S.rec;
  if (!R || R.frameT[S.cur] != null) return;              // first time this frame is shown
  R.frameT[S.cur] = serverMs();
  for (const id of R.pids) {
    const p = S.ph.people.get(id), w = R.who[id];
    if (!p) continue;
    w.received[S.cur] = p.value;
    if (p.rtt != null && S.cur % 10 === 0) w.rtts.push(p.rtt);
  }
}
// value at each frame = the last timestamped phone sample at or before the moment the frame was shown
function alignByTime(frameT, samples, fallback) {
  const sm = samples.slice().sort((a, b) => a[0] - b[0]), out = new Array(frameT.length).fill(null);
  let j = -1;
  const order = frameT.map((t, f) => f).filter((f) => frameT[f] != null).sort((a, b) => frameT[a] - frameT[b]);
  for (const f of order) {
    while (j + 1 < sm.length && sm[j + 1][0] <= frameT[f]) j++;
    out[f] = j >= 0 ? sm[j][1] : sm.length ? sm[0][1] : fallback[f];
  }
  for (let f = 0; f < out.length; f++) if (out[f] == null) out[f] = fallback[f];
  return out;
}
const pct = (a, q) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return Math.round(b[Math.min(b.length - 1, Math.floor(q * b.length))]); };
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
function traceOf(R, id) {
  const w = R.who[id], rc = w.received, p = S.ph.people.get(id) || {};
  if (rc[0] == null) { const f = rc.find((v) => v != null); rc[0] = f == null ? 0 : f; }
  for (let i = 1; i < rc.length; i++) if (rc[i] == null) rc[i] = rc[i - 1];   // safety: no gaps
  const rel = (t) => Math.round((t - R.t0ms) * 10) / 10, last = Math.max(...R.frameT.filter((t) => t != null));
  return {
    values: alignByTime(R.frameT, w.samples, rc), alignment: "timestamp", values_received: rc,
    frame_times_ms: R.frameT.map((t) => (t == null ? null : rel(t))),
    samples: w.samples.filter((x) => x[0] <= last + 1000).map(([t, v]) => [rel(t), v]),
    t0_epoch_ms: Math.round(R.t0ms),
    delay_ms: { median: pct(w.delays, 0.5), p95: pct(w.delays, 0.95), max: pct(w.delays, 1) },
    clock_sync: { phone_rtt_ms: p.syncRtt == null ? null : p.syncRtt, laptop_rtt_ms: S.ph.syncRtt == null ? null : Math.round(S.ph.syncRtt * 10) / 10 },
    scale: "0-100 percent (0 = safe, 100 = maximum hazard)", per: "frame", source: "phone_slider",
    fps: S.meta.fps, num_frames: S.meta.num_frames, started_utc: R.t0, finished_utc: new Date().toISOString(),
    pauses: R.pauses, phone_dropouts: w.dropouts, phone_rtt_ms_median: pct(w.rtts, 0.5), participants_in_room: R.pids.length, frames_skipped: R.skipped,
  };
}
async function finishRecording() {
  const R = S.rec;
  if (R.finishing) return;
  R.finishing = true; renderSlider();
  await wait(online() ? 200 : 700);         // samples from the last frames are still in flight
  const endT = Math.max(...R.frameT.filter((t) => t != null));
  // frames the browser did not show (busy computer): time in between; their number is kept in frames_skipped
  R.skipped = 0;
  for (let i = 1, a = 0; i < R.frameT.length; i++) if (R.frameT[i] != null) {
    for (let k = a + 1; k < i; k++) { R.frameT[k] = R.frameT[a] + ((R.frameT[i] - R.frameT[a]) * (k - a)) / (i - a); R.skipped++; }
    a = i;
  }
  const behind = (id) => !isOn(id) || !(S.ph.people.get(id).upto >= endT);      // its last movements have not arrived yet
  for (let k = 0; k < 40 && R.pids.some(behind); k++) await wait(k < 10 ? 100 : 500);   // a phone that just dropped still holds its last values
  const gone = R.pids.filter(behind);
  if (gone.length) { dropFromRun(gone); toast(`${gone.join(", ")} disconnected at the end: not saved, the video comes back later for them.`, 9000); }
  const video = S.video, saved = [];
  for (const id of R.pids.slice()) {
    const body = { set: S.set, video, pid: id, trace: traceOf(R, id), replace: R.replace };
    for (;;) {
      try { await api("POST", "/api/study/save", body).then((r) => { if (r.status === 409) throw Object.assign(new Error(r.data.description), { final: true }); }); saved.push(id); break; }
      catch (e) {
        if (e.final || (e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status))) { toast(`Not saved for ${id}: ${e.message}`, 9000); break; }
        toast(`⚠ Could not save ${id}: ${e.message}. Trying again… Keep this page open.`, 3500); await wait(3000);
      }
    }
  }
  R.pids = saved; R.done = true; R.finishing = false; S.again = null;
  if (saved.length) S.lastRun = { video, pids: saved };
  S.workLast = clockMs();
  const every = S.cfg.break_minutes || 0;
  if (every && S.workT0 && S.workLast - S.workT0 >= every * 60000) startBreak(Math.round((S.workLast - S.workT0) / 60000));
  S.waitNext = true; renderSlider();
  await wait(1500);
  S.waitNext = false; S.ph.sig = onlineIds().join();
  if (S.ph.sig) await pickNext(false); else { S.rec = null; S.ann = null; S.meta = null; S.video = null; $("#loading").textContent = "Scan the QR code with your phone to continue"; $("#loading").hidden = false; }
}
async function redoLast() {
  if (recOpen() || S.waitNext || S.brk || !S.lastRun) return;
  const ids = S.lastRun.pids.filter(isOn);
  if (!ids.length) return toast("The participants of the previous video are not connected.");
  if (!confirm(`Record the previous video again for ${ids.join(", ")}? The new recording replaces the old one when it finishes${online() ? "" : " (the old one is kept in annotations/_replaced)"}.`)) return;
  S.turn = (S.turn || 0) + 1; S.again = ids; S.allDone = false; S.rated = onlineIds().filter((x) => !ids.includes(x));
  await openStudy(S.lastRun.video);
}

// ---- breaks
function startBreak(min) {
  S.brk = true;
  $("#break-min").textContent = `You have been rating for ${min} minute${min === 1 ? "" : "s"}.`;
  $("#break").hidden = false;
}
function endBreak() { S.brk = false; S.workT0 = null; $("#break").hidden = true; renderSlider(); }

window.addEventListener("beforeunload", (e) => { if (slider() && recOpen()) e.preventDefault(); });
function renderSlider() {
  if (!slider() || !S.ph) return;
  const ps = people().sort((a, b) => (a.id < b.id ? -1 : 1)), on = ps.filter((p) => p.online).length;
  $("#phone-dot").className = on ? "ok" : "";
  $("#phone-state").textContent = S.ph.lost ? "No connection to the annotator program" : on ? `${on} phone${on === 1 ? "" : "s"} connected` : "Waiting for a phone…";
  $("#pair").classList.toggle("small", on > 0);
  const html = ps.map((p) => {
    const st = !p.online ? "disconnected" : recOpen() ? (S.rec.who[p.id] ? (S.playing ? "recording" : "ready") : (S.rated || []).includes(p.id) ? "already rated this one" : "joins at the next video") : (S.rated || []).includes(p.id) && !S.allDone && !(S.rec && S.rec.done) ? "already rated this one" : "ready";
    return `<div class="${p.online ? "" : "off"}"><i></i><b>${p.id}</b><span>${st}</span><span class="n">${p.done} / ${S.ph.total}</span></div>`;
  }).join("");
  const box = $("#people"); if (box._h !== html) box.innerHTML = box._h = html;
  $("#video-title").textContent = S.allDone ? "All done" : "Hazard study";
  $("#save-state").textContent = "";
  const t = $("#rec-toggle"), R = S.rec, busy = R && (R.finishing || R.done), pc = S.meta ? Math.round((100 * S.cur) / Math.max(1, S.meta.num_frames - 1)) : 0;
  $("#rec-redo").hidden = !S.lastRun || recOpen() || !!S.waitNext || !!S.brk || !!S.again;
  t.hidden = !!S.allDone;
  t.disabled = !S.meta || busy || (!on && !S.playing);
  t.textContent = S.playing ? "⏸ Pause (Enter)" : recOpen() && !busy ? "▶ Resume (Enter)" : "▶ Start (Enter)";
  const html2 = S.allDone ? "" : R && R.finishing ? "Saving…" : R && R.done ? "✔ Saved. Opening the next video…"
    : S.playing ? `<span class="rec">● Recording</span> · ${pc}%` : recOpen() ? `Paused at ${pc}% · press Start to continue`
    : !on ? "Connect a phone to start" : !S.meta ? "Loading…" : S.again ? "Recording the previous video again: press Start" : "Ready: press Start";
  const rs = $("#rec-state"); if (rs._h !== html2) rs.innerHTML = rs._h = html2;
}
function sliderKey(e) {           // keys in the Test set; everything else is disabled (forward only)
  const k = e.key;
  if (k === "?") return ($("#help").hidden = false);
  if (k === "Escape") { e.preventDefault(); $("#help").hidden = true; if (S.playing) recToggle(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === "Enter" || k === " ") { e.preventDefault(); if (!e.repeat) recToggle(); }
  else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(k)) { e.preventDefault(); toast("Forward only: the video cannot be moved back or skipped."); }
}

// ------------------------------------------------------------------ drawing
const sc = () => S.meta.work_width / S.meta.width;       // original px -> canvas px
function draw() {
  if (!S.meta) return;
  if (online()) { if (S.clip && S.clip.readyState >= 2) $("#canvas").getContext("2d").drawImage(S.clip, 0, 0, $("#canvas").width, $("#canvas").height); return; }
  const cv = $("#canvas"), ctx = cv.getContext("2d"), im = imgFor(S.cur);
  if (im.complete && im.naturalWidth) ctx.drawImage(im, 0, 0, cv.width, cv.height);
  else { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, cv.width, cv.height); }
  if (slider()) return;         // ratings are never shown on the shared screen
  const k = sc();
  for (const h of S.ann.hazards) {
    let b = h.boxes[S.cur];
    if (S.drag && S.drag.live && h.id === S.sel) b = S.drag.live;
    if (!b || b.src === "absent") continue;
    const sel = h.id === S.sel, col = colorOf(h);
    const outside = h.onset == null || S.cur < h.onset || (h.end != null && S.cur > h.end);
    ctx.save();
    ctx.globalAlpha = outside ? 0.45 : 1;
    ctx.strokeStyle = col; ctx.lineWidth = sel ? 3 : 2;
    ctx.setLineDash(b.src === "manual" ? [] : b.src === "track" ? [10, 5] : [3, 4]);
    const x = b.x * k, y = b.y * k, w = b.w * k, hh = b.h * k;
    ctx.strokeRect(x, y, w, hh); ctx.setLineDash([]);
    const label = `${h.id} ${lvlShort(h)} ${h.class === "other" ? (h.other_label || "other") : (h.class || "?")}${b.src === "manual" ? "" : b.src === "track" ? " · auto" : " · interp"}`;
    ctx.font = "bold 15px system-ui"; const tw = ctx.measureText(label).width;
    ctx.fillStyle = col; ctx.fillRect(x, Math.max(0, y - 20), tw + 10, 20);
    ctx.fillStyle = "#000"; ctx.fillText(label, x + 5, Math.max(15, y - 5));
    if (sel) { ctx.fillStyle = col; for (const [cx, cy] of corners(x, y, w, hh)) ctx.fillRect(cx - 5, cy - 5, 10, 10); }
    ctx.restore();
  }
}
const corners = (x, y, w, h) => [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];

function drawTimeline() {
  const cv = $("#timeline"), r = cv.getBoundingClientRect();
  const rows = Math.max(1, S.ann ? S.ann.hazards.length : 1), rowH = 16, top = 14;
  const H = slider() ? 18 : top + rows * (rowH + 3) + 4;
  cv.style.height = H + "px";
  cv.width = r.width * devicePixelRatio; cv.height = H * devicePixelRatio;
  const ctx = cv.getContext("2d"); ctx.scale(devicePixelRatio, devicePixelRatio);
  const W = r.width, n = S.meta ? S.meta.num_frames : 1, fx = (f) => (f / n) * W, fw = Math.max(1, W / n);
  ctx.fillStyle = "#111317"; ctx.fillRect(0, 0, W, H);
  if (!S.meta) return;
  ctx.fillStyle = "#6b7280"; ctx.font = "10px system-ui";
  const stepS = S.meta.num_frames / S.meta.fps > 30 ? 5 : 1;
  for (let s = 0; s * S.meta.fps < n; s += stepS) { const x = fx(s * S.meta.fps); ctx.fillRect(x, 0, 1, 5); ctx.fillText(s + "s", x + 2, 11); }
  if (!slider()) S.ann.hazards.forEach((h, idx) => {
    const y = top + idx * (rowH + 3), col = colorOf(h);
    if (h.id === S.sel) { ctx.fillStyle = "#ffffff14"; ctx.fillRect(0, y - 1, W, rowH + 2); }
    if (h.onset != null) {
      const e = h.end != null ? h.end : n - 1;
      ctx.fillStyle = col + "40"; ctx.fillRect(fx(h.onset), y, fx(e + 1) - fx(h.onset), rowH);
      if (needsBoxes(h)) for (let f = h.onset; f <= e; f++) if (!h.boxes[f]) { ctx.fillStyle = "#e5484d"; ctx.fillRect(fx(f), y + rowH - 4, fw, 4); }
      ctx.fillStyle = col; ctx.fillRect(fx(h.onset), y, 2, rowH); if (h.end != null) ctx.fillRect(fx(h.end + 1) - 2, y, 2, rowH);
    }
    const cmap = { manual: "#ffffff", track: "#7fb4ff", interp: "#c49cff", absent: "#5a606b" };
    for (const f in h.boxes) { const b = h.boxes[f]; ctx.fillStyle = cmap[b.src]; ctx.fillRect(fx(+f), y + 3, fw, b.src === "manual" ? rowH - 6 : rowH - 9); }
    ctx.fillStyle = col; ctx.font = "bold 10px system-ui"; ctx.fillText(`${h.id} ${lvlShort(h)}`, 2, y + 11);
  });
  ctx.fillStyle = "#fff"; ctx.fillRect(fx(S.cur), 0, Math.max(2, fw), H);
}

// ------------------------------------------------------------------ edits / undo / save
function snapshot() { S.undo.push(JSON.stringify(S.ann)); if (S.undo.length > 100) S.undo.shift(); S.redo = []; }
function changed() {
  if (S.ann.status === "done") S.ann.status = "in_progress";
  draw(); drawTimeline(); updateInfo(); renderStats(); scheduleSave();
}
function fixSel() { if (!hz(S.sel)) S.sel = S.ann.hazards.length ? S.ann.hazards[S.ann.hazards.length - 1].id : null; }
function undo() { if (!S.undo.length) return; S.redo.push(JSON.stringify(S.ann)); S.ann = JSON.parse(S.undo.pop()); fixSel(); renderPanel(); changed(); toast("Undone"); }
function redo() { if (!S.redo.length) return; S.undo.push(JSON.stringify(S.ann)); S.ann = JSON.parse(S.redo.pop()); fixSel(); renderPanel(); changed(); toast("Redone"); }
function scheduleSave() { $("#save-state").textContent = "unsaved…"; clearTimeout(S.saveTimer); S.saveTimer = setTimeout(save, 400); }
async function save(force) {
  clearTimeout(S.saveTimer); S.saveTimer = null;
  if (!S.ann) return;
  S.saving = true; $("#save-state").textContent = "saving…";
  try {
    const r = await api("PUT", `/api/ann/${enc(S.user)}/${enc(S.set)}/${enc(S.video)}${force ? "?force=1" : ""}`, S.ann);
    $("#save-state").textContent = "saved ✓";
    return r;
  } catch (e) { $("#save-state").textContent = "SAVE FAILED"; toast("Could not save: " + e.message, 8000); }
  finally { S.saving = false; }
}
async function flushSave() { if (S.saveTimer) await save(); }
window.addEventListener("beforeunload", (e) => { if (S.saveTimer) { save(); e.preventDefault(); } });

// ------------------------------------------------------------------ hazards panel
function renderPanel() {
  $("#no-hazard").checked = !!S.ann.no_hazard;
  $("#notes").value = S.ann.notes || "";
  const lopts = (v) => `<option value="">— level —</option>` + S.cfg.levels.map((l) => `<option value="${l.key}" ${l.key === v ? "selected" : ""}>${l.label.replace(/ hazard$/, "").replace("Latent imaginative", "Imaginative")}</option>`).join("");
  const opts = (v) => `<option value="">— choose type —</option>` + S.cfg.classes.map((c) => `<option value="${c.key}" ${c.key === v ? "selected" : ""}>${c.label}</option>`).join("");
  $("#hazards").innerHTML = S.ann.hazards.length ? S.ann.hazards.map((h) => `
    <div class="hz ${h.id === S.sel ? "sel" : ""}" data-id="${h.id}" style="--c:${colorOf(h)}">
      <div class="top"><span class="id">${h.id}</span><select class="lvl lv-${h.level || "none"}" title="Hazard level">${lopts(h.level)}</select><select class="cls">${opts(h.class)}</select>
        <button class="del" title="Delete this hazard">🗑</button></div>
      <input class="other" placeholder="Describe the hazard" value="${(h.other_label || "").replace(/"/g, "&quot;")}" ${h.class === "other" ? "" : "hidden"}>
      <div class="tm"><span>Start</span><span class="v">${fmtF(h.onset)}</span><button class="set-on" title="Set onset to current frame ([)">set [</button><button class="go-on" title="Go to onset">go</button>
        <span>End</span><span class="v">${fmtF(h.end)}</span><button class="set-end" title="Set end to current frame (])">set ]</button><button class="go-end" title="Go to end">go</button></div>
      <div class="stats"></div>
    </div>`).join("") : `<p class="muted small">No hazards yet. Go to the hazard onset and press <b>N</b>.</p>`;
  $("#hazards").querySelectorAll(".hz").forEach((el) => {
    const h = hz(el.dataset.id);
    el.onclick = (e) => { if (S.sel !== h.id) { S.sel = h.id; renderPanel(); draw(); drawTimeline(); updateInfo(); } };
    el.querySelector(".lvl").onchange = (e) => { snapshot(); h.level = e.target.value; renderPanel(); changed(); };
    el.querySelector(".cls").onchange = (e) => { snapshot(); h.class = e.target.value; renderPanel(); changed(); };
    el.querySelector(".other").oninput = (e) => { h.other_label = e.target.value; scheduleSave(); draw(); };
    el.querySelector(".other").onfocus = () => snapshot();
    el.querySelector(".del").onclick = (e) => { e.stopPropagation(); deleteHazard(h); };
    el.querySelector(".set-on").onclick = (e) => { e.stopPropagation(); S.sel = h.id; setOnset(); };
    el.querySelector(".set-end").onclick = (e) => { e.stopPropagation(); S.sel = h.id; setEnd(); };
    el.querySelector(".go-on").onclick = (e) => { e.stopPropagation(); if (h.onset != null) seek(h.onset); };
    el.querySelector(".go-end").onclick = (e) => { e.stopPropagation(); if (h.end != null) seek(h.end); };
  });
  const h = selHz();
  $("#sel-label").textContent = h ? `— ${h.id} ${lvlShort(h)} ${classLabel(h.class)}${needsBoxes(h) ? "" : " (boxes optional)"}` : "— select or add a hazard";
  $("#box-tools").querySelectorAll("button").forEach((b) => (b.disabled = !h));
  document.querySelectorAll(".btn-add").forEach((b) => (b.disabled = !!S.ann.no_hazard));
  renderStats(); drawTimeline(); renderLiveBar(); renderWhole(); renderSlider();
  $("#btn-redo-pass").disabled = liveLocked();
}
const fmtF = (f) => (f == null ? "—" : `${f}  (${(f / S.meta.fps).toFixed(2)}s)`);
function renderStats() {
  $("#hazards").querySelectorAll(".hz").forEach((el) => {
    const h = hz(el.dataset.id); if (!h) return;
    const c = { manual: 0, track: 0, interp: 0, absent: 0 }; for (const f in h.boxes) c[h.boxes[f].src]++;
    let miss = 0; if (h.onset != null && needsBoxes(h)) { const e = h.end != null ? h.end : S.meta.num_frames - 1; for (let f = h.onset; f <= e; f++) if (!h.boxes[f]) miss++; }
    el.querySelector(".stats").innerHTML = `boxes: ${c.manual} drawn · ${c.track} auto · ${c.interp} interp · ${c.absent} not visible` +
      (miss ? ` · <span style="color:var(--bad)">${miss} missing</span>` : "");
  });
}
function addHazard(level = "immediate") {
  if (!S.ann || S.ann.no_hazard) return toast("Untick 'No hazard in this video' first.");
  snapshot();
  const id = "H" + (S.ann.next_id || 1); S.ann.next_id = (S.ann.next_id || 1) + 1;
  S.ann.hazards.push({ id, level, class: "", other_label: "", onset: S.cur, end: null, boxes: {} });
  S.sel = id; renderPanel(); changed();
  setTimeout(() => { const s = document.querySelector(`.hz[data-id="${id}"] .cls`); if (s) s.focus(); }, 0);
  const L = lvlOf(level);
  toast(`${id} (${L.label}) created with start at frame ${S.cur}. Choose its type, then ` +
    (L.box_optional ? "optionally box the occluder / region where it could appear." : "drag a box around the object."));
}
function deleteHazard(h) {
  if (!confirm(`Delete ${h.id} and all its boxes?`)) return;
  snapshot(); S.ann.hazards = S.ann.hazards.filter((x) => x !== h); if (S.sel === h.id) S.sel = S.ann.hazards[0] ? S.ann.hazards[0].id : null;
  renderPanel(); changed();
}
function setOnset() { const h = selHz(); if (!h) return; snapshot(); h.onset = S.cur; if (h.end != null && h.end < h.onset) h.end = null; renderPanel(); changed(); }
function setEnd() {
  const h = selHz(); if (!h) return;
  if (h.onset != null && S.cur < h.onset) return toast("End must be at or after the onset.");
  snapshot(); h.end = S.cur;
  let pruned = 0;  // auto boxes past the end are meaningless
  for (const f in h.boxes) if (+f > h.end && h.boxes[f].src !== "manual") { delete h.boxes[f]; pruned++; }
  renderPanel(); changed(); if (pruned) toast(`End set. Removed ${pruned} auto box(es) after the end.`);
}

// ------------------------------------------------------------------ box tools
function keyframes(h) { return Object.keys(h.boxes).map(Number).filter((f) => h.boxes[f].src === "manual").sort((a, b) => a - b); }
function setBox(h, f, b) { h.boxes[f] = b; }
function deleteBox() { const h = selHz(); if (!h || !h.boxes[S.cur]) return; snapshot(); delete h.boxes[S.cur]; changed(); }
function markAbsent(run) {
  const h = selHz(); if (!h) return; snapshot();
  if (!run) { h.boxes[S.cur] = { src: "absent" }; seek(S.cur + 1); return changed(); }
  const e = h.end != null ? h.end : S.meta.num_frames - 1; let f = S.cur, n = 0;
  for (; f <= e; f++) { const b = h.boxes[f]; if (b && b.src === "manual" && f !== S.cur) break; h.boxes[f] = { src: "absent" }; n++; }
  changed(); toast(`${n} frame(s) marked not visible.`);
}
function clearAhead() {
  const h = selHz(); if (!h) return; snapshot(); let n = 0;
  for (const f in h.boxes) if (+f > S.cur && h.boxes[f].src !== "manual") { delete h.boxes[f]; n++; }
  changed(); toast(`Removed ${n} auto/interpolated box(es) after frame ${S.cur}.`);
}
function interpolate() {
  const h = selHz(); if (!h) return;
  const fs = Object.keys(h.boxes).map(Number).filter((f) => h.boxes[f].src !== "absent").sort((a, b) => a - b);
  snapshot(); let n = 0;
  for (let i = 0; i + 1 < fs.length; i++) {
    const a = fs[i], b = fs[i + 1]; if (b - a < 2) continue;
    let blocked = false; for (let f = a + 1; f < b; f++) if (h.boxes[f]) { blocked = true; break; }
    if (blocked) continue;
    const A = h.boxes[a], B = h.boxes[b];
    for (let f = a + 1; f < b; f++) {
      const t = (f - a) / (b - a), L = (p) => A[p] + (B[p] - A[p]) * t;
      h.boxes[f] = { x: L("x"), y: L("y"), w: L("w"), h: L("h"), src: "interp" }; n++;
    }
  }
  changed(); toast(n ? `Interpolated ${n} frame(s).` : "No gaps between two boxes to interpolate.");
}
function jumpKey(dir) {
  const h = selHz(); if (!h) return; const ks = keyframes(h);
  const t = dir > 0 ? ks.find((f) => f > S.cur) : [...ks].reverse().find((f) => f < S.cur);
  if (t != null) seek(t); else toast("No more drawn boxes in that direction.");
}
function nextMissing() {
  const h = selHz(); if (!h || h.onset == null) return;
  if (!needsBoxes(h)) return toast(`${h.id}: imaginative hazard, boxes are optional.`);
  const e = h.end != null ? h.end : S.meta.num_frames - 1;
  for (let k = 1; k <= e - h.onset + 1; k++) { const f = h.onset + ((S.cur - h.onset + k) % (e - h.onset + 1)); if (!h.boxes[f]) return seek(f); }
  toast(`${h.id}: every frame between onset and end has a box ✓`);
}

// ------------------------------------------------------------------ tracking
async function track(dir) {
  const h = selHz(); if (!h) return;
  if (S.job) return toast("Already tracking.");
  const b = h.boxes[S.cur];
  if (!b || b.src === "absent") return toast("Draw a box on this frame first (drag on the video), then press T.");
  const n = S.meta.num_frames;
  let stop;
  if (dir > 0) {
    const nk = keyframes(h).find((f) => f > S.cur);
    stop = Math.min(nk != null ? nk - 1 : n - 1, h.end != null ? h.end : n - 1);
  } else {
    const pk = [...keyframes(h)].reverse().find((f) => f < S.cur);
    stop = Math.max(pk != null ? pk + 1 : 0, h.onset != null ? h.onset : 0);
  }
  if ((stop - S.cur) * dir <= 0) return toast(dir > 0 ? "Nothing to track: next drawn box or hazard end is right here." : "Nothing to track backward: onset or previous drawn box is right here.");
  snapshot();
  // replace stale auto boxes in the range (manual boxes are never overwritten)
  for (let f = S.cur + dir; (f - stop) * dir <= 0; f += dir) if (h.boxes[f] && h.boxes[f].src !== "manual" && h.boxes[f].src !== "absent") delete h.boxes[f];
  const r = await api("POST", "/api/track", { set: S.set, video: S.video, start: S.cur, stop, box: [b.x, b.y, b.w, b.h] });
  S.job = { id: r.data.job, hid: h.id, start: S.cur, stop, dir };
  $("#trackbar").hidden = false; $("#track-msg").textContent = `Tracking ${h.id} ${dir > 0 ? "forward" : "backward"} (frames ${S.cur}→${stop})…`;
  pollTrack();
}
async function pollTrack() {
  const job = S.job; if (!job) return;
  let r;
  try { r = (await api("GET", `/api/track/${job.id}`)).data; } catch (e) { finishTrack(); return toast("Tracking error: " + e.message, 8000); }
  if (S.job !== job) return;
  const h = hz(job.hid);
  if (h) {
    let last = null;
    for (const f in r.boxes) {
      if (h.boxes[f] && (h.boxes[f].src === "manual" || h.boxes[f].src === "absent")) continue;
      const [x, y, w, hh] = r.boxes[f]; h.boxes[f] = { x, y, w, h: hh, src: "track" };
      if (last == null || (+f - last) * job.dir > 0) last = +f;
    }
    if (last != null) seek(last);
    $("#track-prog").value = r.progress; renderStats();
  }
  if (!r.done) { setTimeout(pollTrack, 250); return; }
  finishTrack();
  if (r.error) return toast("Tracker error: " + r.error, 10000);
  if (r.lost_at != null) { seek(r.lost_at); toast(`⚠ Tracker lost the object at frame ${r.lost_at}. Draw the box here (or press V if it is not visible), then press T to continue.`, 9000); }
  else toast(`Tracked to frame ${job.stop}. Scrub through and fix any wrong box by redrawing it, then press T again.`, 6000);
  changed(); save();
}
function finishTrack() { S.job = null; $("#trackbar").hidden = true; }
async function cancelTrack() {
  if (!S.job) return; const id = S.job.id;
  try { await api("POST", `/api/track/${id}/cancel`); } catch (e) { }
  finishTrack(); changed(); save(); toast("Tracking stopped. Boxes so far are kept.");
}

// ------------------------------------------------------------------ canvas mouse
function canvasPt(e) {
  const cv = $("#canvas"), r = cv.getBoundingClientRect(), k = sc();
  return { x: ((e.clientX - r.left) / r.width) * cv.width / k, y: ((e.clientY - r.top) / r.height) * cv.height / k, pxPerOrig: (r.width / cv.width) * k };
}
$("#canvas").addEventListener("mousedown", (e) => {
  if (!S.ann || S.job || slider()) return;
  const h = selHz();
  if (!h) return toast(S.ann.no_hazard ? "This video is marked 'no hazard'." : "Press N (or + New hazard) first, then draw its box.");
  stopPlay();
  const p = canvasPt(e), b = h.boxes[S.cur], tol = 9 / p.pxPerOrig;
  let mode = "draw", corner = null;
  if (b && b.src !== "absent") {
    const cs = [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]];
    corner = cs.findIndex(([cx, cy]) => Math.abs(p.x - cx) < tol && Math.abs(p.y - cy) < tol);
    if (corner >= 0) mode = "resize";
    else if (p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h) mode = "move";
  }
  S.drag = { mode, corner, p0: p, b0: b ? { ...b } : null, live: null };
});
window.addEventListener("mousemove", (e) => {
  if (!S.drag) {
    if (!S.ann || !S.meta) return;
    const h = selHz(), b = h && h.boxes[S.cur], cv = $("#canvas");
    if (e.target !== cv || !b || b.src === "absent") { cv.style.cursor = "crosshair"; return; }
    const p = canvasPt(e), tol = 9 / p.pxPerOrig;
    const onC = [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]].some(([cx, cy]) => Math.abs(p.x - cx) < tol && Math.abs(p.y - cy) < tol);
    cv.style.cursor = onC ? "nwse-resize" : (p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h) ? "move" : "crosshair";
    return;
  }
  const d = S.drag, p = canvasPt(e), W = S.meta.width, H = S.meta.height;
  const px = clamp(p.x, 0, W), py = clamp(p.y, 0, H);
  if (d.mode === "draw") d.live = { x: Math.min(d.p0.x, px), y: Math.min(d.p0.y, py), w: Math.abs(px - d.p0.x), h: Math.abs(py - d.p0.y), src: "manual" };
  else if (d.mode === "move") {
    const b = d.b0; d.live = { ...b, x: clamp(b.x + p.x - d.p0.x, -b.w / 2, W - b.w / 2), y: clamp(b.y + p.y - d.p0.y, -b.h / 2, H - b.h / 2), src: "manual" };
  } else {
    const b = d.b0; let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
    if (d.corner === 0 || d.corner === 2) x0 = px; else x1 = px;
    if (d.corner === 0 || d.corner === 1) y0 = py; else y1 = py;
    d.live = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0), src: "manual" };
  }
  draw();
});
window.addEventListener("mouseup", () => {
  const d = S.drag; if (!d) return; S.drag = null;
  const h = selHz();
  if (!d.live || !h) return draw();
  if (d.live.w < 4 || d.live.h < 4) { draw(); return; }
  snapshot(); setBox(h, S.cur, d.live);
  if (h.onset == null || S.cur < h.onset) { if (h.onset == null) h.onset = S.cur; }
  changed(); renderPanel();
  const hasAutoAhead = Object.keys(h.boxes).some((f) => +f > S.cur && h.boxes[f].src === "track");
  toast(hasAutoAhead ? "Box corrected. Press T to re-track from here (replaces auto boxes up to your next drawn box)." : "Box saved. Press T to track it forward automatically.");
});

// ------------------------------------------------------------------ timeline mouse
let tlDrag = false;
function tlSeek(e) {
  const cv = $("#timeline"), r = cv.getBoundingClientRect();
  const f = ((e.clientX - r.left) / r.width) * S.meta.num_frames; seek(Math.floor(f));
  const row = Math.floor((e.clientY - r.top - 14) / 19);
  if (!tlDrag && S.ann.hazards[row] && S.ann.hazards[row].id !== S.sel) { S.sel = S.ann.hazards[row].id; renderPanel(); draw(); }
}
$("#timeline").addEventListener("mousedown", (e) => { if (!S.meta || slider()) return; stopPlay(); tlSeek(e); tlDrag = true; });
window.addEventListener("mousemove", (e) => { if (tlDrag) tlSeek(e); });
window.addEventListener("mouseup", () => (tlDrag = false));
window.addEventListener("resize", () => S.meta && drawTimeline());

// ------------------------------------------------------------------ done
async function markDone(force) {
  if (S.job) return toast("Wait for tracking to finish.");
  if (liveLocked()) return toast("Finish the first pass (play the video to the end) first.");
  snapshot(); const prev = S.ann.status; S.ann.status = "done";
  // auto boxes outside [onset, end] are not part of the hazard
  for (const h of S.ann.hazards) for (const f in h.boxes)
    if (h.boxes[f].src !== "manual" && ((h.onset != null && +f < h.onset) || (h.end != null && +f > h.end))) delete h.boxes[f];
  const r = await save(force);
  if (!r) return;
  if (r.status === 409) {
    S.ann.status = prev === "done" ? "in_progress" : prev;
    $("#problems").innerHTML = `<b>Not complete yet:</b><ul>${r.data.problems.map((p) => `<li>${p}</li>`).join("")}</ul>` +
      `<button id="force-done">Mark complete anyway</button>`;
    $("#force-done").onclick = () => markDone(true);
    return;
  }
  $("#problems").innerHTML = "";
  await refreshList();
  const idx = S.videos.findIndex((v) => v.video === S.video);
  const nxt = S.videos.slice(idx + 1).concat(S.videos.slice(0, idx)).find((v) => v.status !== "done");
  if (nxt) { toast(`${S.video} complete ✔ Opening ${nxt.video}`); openVideo(nxt.video); }
  else toast("🎉 All videos in this set are complete! Press Export to download your annotations.", 10000);
}

// ------------------------------------------------------------------ wiring
function wire() {
  $("#b-play").onclick = play; $("#b-start").onclick = () => seek(0); $("#b-end").onclick = () => seek(S.meta.num_frames - 1);
  $("#b-back1").onclick = () => seek(S.cur - 1); $("#b-fwd1").onclick = () => seek(S.cur + 1);
  $("#b-back10").onclick = () => seek(S.cur - 10); $("#b-fwd10").onclick = () => seek(S.cur + 10);
  $("#btn-add-imm").onclick = () => addHazard("immediate"); $("#btn-add-lat").onclick = () => addHazard("latent");
  $("#btn-add-img").onclick = () => addHazard("latent_imaginative"); $("#btn-done").onclick = () => markDone(false);
  $("#t-track").onclick = () => track(1); $("#t-trackback").onclick = () => track(-1);
  $("#t-interp").onclick = interpolate; $("#t-absent").onclick = () => markAbsent(false); $("#t-absent-run").onclick = () => markAbsent(true);
  $("#t-del").onclick = deleteBox; $("#t-clear-ahead").onclick = clearAhead;
  $("#t-prevkey").onclick = () => jumpKey(-1); $("#t-nextkey").onclick = () => jumpKey(1); $("#t-nextmiss").onclick = nextMissing;
  $("#track-cancel").onclick = cancelTrack;
  $("#live-start").onclick = play; $("#live-skip").onclick = skipLivePass; $("#btn-redo-pass").onclick = redoLivePass;
  $("#whole-btns").querySelectorAll("button").forEach((b) => (b.onclick = () => (b.dataset.nh ? toggleNoHazard(b.dataset.nh) : toggleVideoLabel(b.dataset.l))));
  $("#whole-done").onclick = confirmVideoLabels;
  $("#rec-toggle").onclick = () => recToggle(); $("#rec-redo").onclick = redoLast; $("#break-go").onclick = endBreak;
  $("#whole-other").oninput = (e) => { S.ann.video_other_label = e.target.value; scheduleSave(); };
  $("#whole-other").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); confirmVideoLabels(); } };
  $("#live-lvls").querySelectorAll("button").forEach((b) => (b.onclick = () => setLevel(b.dataset.l)));
  $("#btn-list").onclick = () => { $("#video-list").hidden = !$("#video-list").hidden; refreshList(); };
  $("#btn-prev").onclick = () => navVideo(-1); $("#btn-next").onclick = () => navVideo(1);
  $("#btn-export").onclick = async () => { await flushSave(); if (S.cfg.download) $("#send").hidden = false; location.href = slider() ? "/api/study/export" : `/api/export/${enc(S.user)}`; };
  $("#btn-help").onclick = () => { $("#help").hidden = false; }; $("#send-close").onclick = () => { $("#send").hidden = true; }; $("#help-close").onclick = () => { $("#help").hidden = true; };
  $("#btn-logout").onclick = async () => {
    if (online()) {
      if (recOpen() && !confirm("This video is not finished and will not be saved. Log out?")) return;
      S.rec = null; try { await api("POST", "/api/online/logout", {}); } catch (e) { return toast("No connection. Try again."); }
    } else await flushSave();
    location.reload();
  };
  $("#over-go").onclick = () => location.reload();
  $("#no-hazard").onchange = (e) => {
    if (e.target.checked && S.ann.hazards.length) { e.target.checked = false; return toast("Delete the hazards first, or leave this unticked."); }
    snapshot(); S.ann.no_hazard = e.target.checked; renderPanel(); changed();
  };
  $("#notes").oninput = (e) => { S.ann.notes = e.target.value; scheduleSave(); };
  document.addEventListener("keydown", onKey);
}
function navVideo(d) { const i = S.videos.findIndex((v) => v.video === S.video); const t = S.videos[i + d]; if (t) openVideo(t.video); }
function onKey(e) {
  if (!$("#login").hidden) return;
  if (e.key === "Escape" && (!$("#help").hidden || !$("#video-list").hidden)) { $("#help").hidden = true; $("#video-list").hidden = true; return; }
  if (slider() && !(e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return sliderKey(e);
  if (!S.meta) return;                                   // video still loading
  const tag = e.target.tagName;
  const typing = tag === "TEXTAREA" || (tag === "INPUT" && !["checkbox", "radio", "button"].includes(e.target.type));
  if (typing) { if (e.key === "Escape") e.target.blur(); return; }
  if (tag === "INPUT") e.target.blur();                 // checkbox focus must not eat shortcuts
  if (whole() && !e.ctrlKey && !e.metaKey && !e.altKey) {   // whole-video mode: label keys + navigation only
    const l = { n: "immediate", N: "immediate", 1: "immediate", l: "latent", 2: "latent", L: "latent_imaginative", 3: "latent_imaginative" }[e.key];
    if (l) { e.preventDefault(); return toggleVideoLabel(l); }
    const nh = { 4: "normal", 5: "hazard_background" }[e.key];
    if (nh) { e.preventDefault(); return toggleNoHazard(nh); }
    if (e.key === "Enter") { e.preventDefault(); return confirmVideoLabels(); }
    if (!["ArrowLeft", "ArrowRight", "Home", "End", " ", "Escape", "?"].includes(e.key)) return;
  }
  if (liveLocked() && !e.ctrlKey && !e.metaKey && !e.altKey && liveKey(e)) return;
  if (tag === "SELECT" && ["ArrowUp", "ArrowDown", "Enter"].includes(e.key)) return;   // let dropdown navigate
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); return redo(); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key, step = e.shiftKey ? 10 : 1;
  if (k === " ") { e.preventDefault(); if (tag === "SELECT") e.target.blur(); if (!e.repeat) spaceDown(); return; }
  const map = {
    " ": play, ArrowRight: () => { stopPlay(); seek(S.cur + step); }, ArrowLeft: () => { stopPlay(); seek(S.cur - step); },
    Home: () => seek(0), End: () => seek(S.meta.num_frames - 1),
    n: () => addHazard("immediate"), N: () => addHazard("immediate"),
    l: () => addHazard("latent"), L: () => addHazard("latent_imaginative"), "[": setOnset, "]": setEnd,
    "{": () => { const h = selHz(); if (h && h.onset != null) seek(h.onset); }, "}": () => { const h = selHz(); if (h && h.end != null) seek(h.end); },
    t: () => track(1), T: () => track(-1), i: interpolate, I: interpolate, v: () => markAbsent(false), V: () => markAbsent(true),
    Delete: deleteBox, Backspace: deleteBox, ",": () => jumpKey(-1), ".": () => jumpKey(1), m: nextMissing, M: nextMissing,
    Escape: () => { if (S.job) cancelTrack(); stopPlay(); $("#help").hidden = true; $("#video-list").hidden = true; },
    "?": () => ($("#help").hidden = false),
  };
  if (/^[1-9]$/.test(k)) { const h = S.ann.hazards[+k - 1]; if (h) { S.sel = h.id; renderPanel(); draw(); updateInfo(); } e.preventDefault(); return; }
  if (map[k]) { e.preventDefault(); if (tag === "SELECT") e.target.blur(); map[k](); }
}

// a clicked button keeps focus; Space/Enter would then re-click it on top of our shortcut
document.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) b.blur(); });
wire(); init();
