"use strict";
/* Phone hazard slider. The participant joins the screen's session with their ID, then this page sends
   the slider value (0-100) to the server and shows the screen's playback state. Every change of the
   slider is time-stamped here; the screen matches the values to the video frames. */
const $ = (s) => document.querySelector(s);
const code = (new URLSearchParams(location.search).get("c") || "").toUpperCase();
const rnd = () => Math.random().toString(36).slice(2, 12);
const store = (st, k, v) => { try { if (v === undefined) return st.getItem(k); if (v === null) st.removeItem(k); else st.setItem(k, v); } catch (e) { } return null; };
let dev = store(localStorage, "hz_dev");
if (!dev) { dev = rnd() + rnd(); store(localStorage, "hz_dev", dev); }
const P = { id: null, v: 0, cmd: null, rtt: null, desk: {}, me: {}, solo: false, deskOnline: false, ok: false, err: "",
  // timestamped samples [seq, phoneClockMs, value], kept until the server acknowledges them
  samples: [], seq: 0, lastV: null, boot: rnd(),
  sync: [], off: null, syncRtt: null };      // clock offset phone -> server (ms), from the min-RTT exchange
const nowMs = () => performance.timeOrigin + performance.now();
function addSample() {
  if (P.v === P.lastV) return;
  P.lastV = P.v;
  P.samples.push([++P.seq, Math.round(nowMs() * 10) / 10, P.v]);
  if (P.samples.length > 5000) P.samples.splice(0, P.samples.length - 5000);
}
async function post(what, body) {
  const r = await fetch(`/api/phone/${code}/${what}`, { method: "POST", headers: { "Content-Type": "application/json" },
    cache: "no-store", signal: AbortSignal.timeout(8000), body: JSON.stringify(Object.assign({ dev }, body)) });
  let d = {}; try { d = await r.json(); } catch (e) { }
  return { ok: r.ok, status: r.status, d };
}

// ------------------------------------------------------------------ joining
const home = code.length > 6;       // password-protected version: the QR code belongs to one logged-in participant
const show = (id) => ["join", "create", "welcome", "main"].forEach((x) => ($("#" + x).hidden = x !== id));
let joining = false;
async function join(body) {
  if (joining) return;
  joining = true; const err = $(body.new ? "#c-err" : "#j-err"); err.textContent = "";
  document.querySelectorAll("#join button, #create button").forEach((b) => (b.disabled = true));
  try {
    const r = await post("join", body);
    if (!r.ok) throw new Error(r.d.description || `Error ${r.status}`);
    P.id = r.d.id;
    store(localStorage, "hz_id", P.id);            // offered next time on this phone
    store(sessionStorage, "hz_in", code + P.id);   // reloading this page goes straight back in
    $("#my-id").textContent = P.id;
    if (body.new) {
      const mine = P.id.split("-")[0];
      $("#w-id").textContent = mine;
      $("#w-note").innerHTML = `<b>Remember it.</b> To continue another day, use the same computer and type <b>${mine}</b>.<br><small>In your ratings it appears as ${P.id}.</small>`;
      show("welcome");
    } else start();
  } catch (e) {
    err.textContent = e instanceof TypeError ? (home ? "No connection. Try again." : "Cannot reach the computer. Are you on the same Wi-Fi?") : e.message;
  }
  joining = false;
  document.querySelectorAll("#join button, #create button").forEach((b) => (b.disabled = false));
}
$("#j-new").onclick = () => { $("#c-err").textContent = ""; show("create"); $("#c-id").focus(); };
$("#c-back").onclick = () => show("join");
$("#c-go").onclick = () => { if ($("#c-id").value.trim()) join({ new: true, name: $("#c-id").value }); else $("#c-err").textContent = "Type an ID first."; };
$("#c-id").onkeydown = (e) => { if (e.key === "Enter") $("#c-go").onclick(); };
$("#j-go").onclick = () => { if ($("#j-id").value.trim()) join({ id: $("#j-id").value }); else $("#j-err").textContent = "Type your ID first."; };
$("#j-id").onkeydown = (e) => { if (e.key === "Enter") $("#j-go").onclick(); };
$("#j-same").onclick = () => join({ id: store(localStorage, "hz_id") });
$("#w-ok").onclick = () => start();
function start() { show("main"); addSample(); wake(); renderValue(); render(); if (!loop.on) { loop.on = true; loop(); } }

// ------------------------------------------------------------------ slider
const track = $("#track");
// The lowest part of the track is all 0 and the highest part all 100, so that resting the thumb at the
// bottom gives exactly 0 and both ends are easy to reach without looking. In between it is linear.
const ZERO = 0.12, FULL = 0.06;
const barAt = (v) => 100 * (v === 0 ? ZERO / 2 : ZERO + (v / 100) * (1 - ZERO - FULL));    // % of the track height
// Every video starts with the slider at 0: it goes back by itself and can be moved once the video plays.
const locked = () => !((P.desk.run || []).includes(P.id) && !P.desk.finished);
function setFromY(clientY) {
  if (locked()) return;
  const r = track.getBoundingClientRect();
  P.v = Math.round(Math.max(0, Math.min(100, (((r.bottom - clientY) / r.height - ZERO) / (1 - ZERO - FULL)) * 100)));
  addSample(); renderValue();
}
function renderValue() {
  const h = track.clientHeight;
  $("#fill").style.height = barAt(P.v) + "%";
  $("#fill").style.setProperty("--h", h + "px");     // gradient spans the whole track, not just the fill
  $("#thumb").style.bottom = barAt(P.v) + "%";
  $("#value").innerHTML = `${P.v}<small>%</small>`;
}
track.addEventListener("pointerdown", (e) => { track.setPointerCapture(e.pointerId); setFromY(e.clientY); e.preventDefault(); });
track.addEventListener("pointermove", (e) => { if (track.hasPointerCapture(e.pointerId)) setFromY(e.clientY); });
document.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });   // no page scroll / pull-to-refresh
document.addEventListener("contextmenu", (e) => e.preventDefault());
window.addEventListener("resize", renderValue);

// ------------------------------------------------------------------ buttons
$("#b-play").onclick = () => { P.cmd = "toggle"; };
$("#b-stop").onclick = async () => {
  const mid = (P.desk.run || []).includes(P.id);
  if (!confirm((mid ? "Your rating of this video is not finished and will not be saved.\n\n" : "") +
    `Stop for now? Everything you have finished is saved. To continue later, ${home ? "log in on the computer again with your ID and password" : `scan the code again and use your ID ${P.id}`}.`)) return;
  try { await post("leave", { id: P.id }); } catch (e) { }
  store(sessionStorage, "hz_in", home ? "stopped" : null);
  location.reload();
};

// ------------------------------------------------------------------ network loop
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function loop() {
  for (;;) {
    const t0 = performance.now(), cmd = P.cmd, c0 = nowMs();
    try {
      const r = await post("value", { id: P.id, v: P.v, cmd, rtt: P.rtt, boot: P.boot, off: P.off, sync_rtt: P.syncRtt, t: c0,
        samples: P.off == null ? [] : P.samples });
      const d = r.d;
      if (r.status === 410) {                          // the computer was restarted, or we were away for long
        const k = await post("join", { id: P.id });
        P.ok = false; P.err = k.ok ? "Reconnecting…" : k.d.description || "Reconnecting…";
      } else if (!r.ok) { P.ok = false; P.err = d.description || `Error ${r.status}`; }
      else {
        const rtt = performance.now() - t0, c1 = nowMs();
        // clock sync: server time ts was read about halfway through the round trip
        P.sync.push({ rtt: c1 - c0, off: d.ts - (c0 + c1) / 2 });
        if (P.sync.length > 40) P.sync.shift();
        const best = P.sync.reduce((a, b) => (b.rtt < a.rtt ? b : a));
        P.off = best.off; P.syncRtt = best.rtt;
        P.samples = P.samples.filter((x) => x[0] > d.ack);
        P.rtt = P.rtt == null ? rtt : P.rtt * 0.9 + rtt * 0.1;
        P.ok = true; P.err = ""; P.desk = d.desk || {}; P.deskOnline = d.desk_online; P.me = d.me || {}; P.solo = d.solo;
        if (cmd && P.cmd === cmd) P.cmd = null;
      }
    } catch (e) { P.ok = false; P.err = "Cannot reach the computer. " + (home ? "Check your internet connection." : "Same Wi-Fi? Is the study still running?"); }
    render();
    await sleep(Math.max(0, (P.ok ? 100 : 1000) - (performance.now() - t0)));
  }
}

function render() {
  if (locked() && P.v !== 0) { P.v = 0; addSample(); renderValue(); }
  track.classList.toggle("lock", locked());
  const live = P.ok && P.deskOnline, d = live ? P.desk : {};
  const inRun = (d.run || []).includes(P.id), had = (d.rated || []).includes(P.id);
  $("#dot").className = live ? "ok" : P.ok ? "warn" : "";
  $("#status-text").textContent = !P.ok ? (P.err || "Connecting…")
    : !P.deskOnline ? "Connected, but the study page on the screen is closed." : "Connected";
  const pct = d.n ? Math.round((100 * (d.frame || 0)) / Math.max(1, d.n - 1)) : 0;
  const state = !live || d.loading ? "" : d.brk || d.all_done ? "" : d.finished ? "saved ✔"
    : inRun ? (d.playing ? `<span class="rec">● recording ${pct}%</span>` : `paused at ${pct}%`) : "ready";
  $("#video-line").innerHTML = P.me.total ? `<b>${P.me.done}</b> of ${P.me.total} videos done${state ? " · " + state : ""}` : state;
  const cover = !live ? "" : d.brk ? "Time for a break ☕<small>Rest your eyes for a few minutes. If you want to stop for today, press “Stop for now”. Your work is saved.</small>"
    : d.all_done || (!inRun && P.me.total && P.me.done >= P.me.total) ? "All done 🎉<small>You have rated every video. Thank you!</small>"
    : had && !inRun && !d.finished ? "Already rated<small>You have done this video before. Please wait for the next one.</small>"
    : !inRun && (d.run || []).length && !d.finished ? "Please wait<small>You join at the next video.</small>" : "";
  if ($("#cover").dataset.t !== cover) { $("#cover").dataset.t = cover; $("#cover").innerHTML = cover; }
  $("#cover").hidden = !cover;
  const play = $("#b-play");
  play.hidden = !P.solo || !!d.all_done;
  play.disabled = !live || !!d.loading || (!!d.finished && !d.brk);
  play.textContent = d.brk ? "▶ Continue" : d.playing ? "⏸ Pause" : (d.run || []).length && !d.finished ? "▶ Resume" : "▶ Start";
  play.classList.toggle("pause", !!d.playing);
  track.classList.toggle("off", !live);
}

// keep the screen on where the browser allows it (needs https on most phones; touching the slider also keeps it awake)
async function wake() { try { if (navigator.wakeLock && document.visibilityState === "visible") await navigator.wakeLock.request("screen"); } catch (e) { } }
document.addEventListener("visibilitychange", () => { if (P.id) wake(); });

(function begin() {
  if (!/^([A-Z0-9]{6}|[A-Z0-9]{24})$/.test(code)) {
    document.querySelectorAll("#join button, #join input, #join .or").forEach((x) => (x.hidden = true));
    $("#j-err").textContent = "Scan the QR code on the screen to open this page."; return;
  }
  if (home) {
    document.querySelectorAll("#j-new, #join input, #join .or, #j-go").forEach((x) => (x.hidden = true));
    $("#j-same").hidden = false; $("#j-same").textContent = "Continue"; $("#j-same").onclick = () => join({});
    if (store(sessionStorage, "hz_in") !== "stopped") join({});
    return;
  }
  const last = store(localStorage, "hz_id"), inside = store(sessionStorage, "hz_in");
  if (last) { $("#j-same").hidden = false; $("#j-same").textContent = `Continue as ${last.split("-")[1]?.length === 6 ? last.split("-")[0] : last}`; $("#j-new").textContent = "I am somebody else, and new"; }
  if (last && inside === code + last) join({ id: last });
})();
