"""Build index.html from hazard-study rating zips.

    py docs/build.py [zip ...]      (no zips given: every hazard_ratings_*.zip in Downloads)

Zips are merged: for each annotator and clip, the newest rating counts once.
IDs starting with TEST are left out. Slider values are not put in the page."""
import json, re, sys, zipfile
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
STUDY = HERE.parent / "hazard-study" / "videos.json"
zips = [Path(a) for a in sys.argv[1:]] or sorted((Path.home() / "Downloads").glob("hazard_ratings_*.zip"))
if not zips:
    sys.exit("No hazard_ratings_*.zip found.")
clips = sorted(json.loads(STUDY.read_text(encoding="utf-8"))["videos"], key=int)
known, best, tests = set(clips), {}, set()
for z in zips:
    with zipfile.ZipFile(z) as f:
        for n in f.namelist():
            m = re.fullmatch(r"([A-Z0-9]+-[A-Z0-9]+)/[^/]+/(\d+)\.json", n)
            if not m:
                continue
            j = json.loads(f.read(n))
            pid, clip = m.groups()
            if j.get("status") != "done":
                continue
            if clip not in known:
                print("  not in the study, skipped:", n)
                continue
            if pid.startswith("TEST"):
                tests.add((pid, clip))
                continue
            t = datetime.fromisoformat(j["updated_utc"]).timestamp()
            v = j["video_meta"]
            if t > best.get((pid, clip), (0,))[0]:
                best[pid, clip] = (int(t), round(v["num_frames"] / v["fps"], 2))
people = {}
for (pid, clip), (t, sec) in best.items():
    people.setdefault(pid, []).append([t, int(clip), sec])
if not people:
    sys.exit("No finished ratings found.")
short = [p.split("-")[0] for p in people]
data = dict(clips=[int(c) for c in clips], tests=len(tests),
            people=[dict(name=p.split("-")[0] if short.count(p.split("-")[0]) == 1 else p, r=sorted(r))
                    for p, r in sorted(people.items(), key=lambda x: (-len(x[1]), x[0]))])
page = (HERE / "template.html").read_text(encoding="utf-8")
(HERE / "index.html").write_text(page.replace("/*DATA*/null", json.dumps(data, separators=(",", ":")).replace("<", "\\u003c")), encoding="utf-8")
for p in data["people"]:
    print(p["name"], len(p["r"]), f"{sum(x[2] for x in p['r']) / 60:.1f} min")
print("test ratings left out:", len(tests), "| zips:", len(zips))
