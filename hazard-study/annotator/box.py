"""Study videos that stay in a shared Box folder ("People with the link"): no Box login or key needed.

Participants: Store fetches each video when it is needed, a few ahead, and checks it (videos.json).
Study team:   list_folder() reads the names and numbers of all files once, for make_repo.py.
Box does not document these addresses; if they change, only this file needs repair."""
import hashlib, http.cookiejar, json, os, re, threading, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path

HEAD = {"User-Agent": "Mozilla/5.0 (compatible; study-video-fetch)"}
AHEAD, KEEP = 3, 40             # videos fetched in advance / kept on disk


def split(link):
    m = re.match(r"^(https?://[\w.:-]+)/(?:s|v)/([\w-]+)", link)
    if not m:
        raise ValueError("This does not look like a Box folder link (https://app.box.com/s/...).")
    return m[1], m[2]


def list_folder(link):
    """{name: (file id, bytes)} of all files in the shared folder."""
    base, name = split(link)
    web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    out, page, pages = {}, 1, 1
    while page <= pages:
        with web.open(urllib.request.Request(f"{base}/s/{name}?page={page}&sortColumn=name&sortDirection=ASC", headers=HEAD), timeout=30) as r:
            html = r.read().decode("utf-8", "replace")
        i = html.find("Box.postStreamData")
        data = json.JSONDecoder().raw_decode(html, html.index("{", i))[0] if i >= 0 else {}
        d = data.get("/app-api/enduserapp/shared-folder")
        if not d:
            raise ValueError("Box did not show a folder here. Is it a folder link, set to 'People with the link', without a password?")
        if not d.get("allowFolderDownload", True):
            raise ValueError("Downloading is switched off for this link. Allow it in Box: Share > Link Settings.")
        out.update({x["name"]: (str(x["id"]), x.get("itemSize")) for x in d["items"] if x["type"] == "file"})
        pages = d.get("pageCount") or 1
        page += 1
        time.sleep(0.2)
    return out


class Store:
    def __init__(self, manifest, folder):
        m = json.loads(Path(manifest).read_text(encoding="utf-8"))
        self.base, self.name = split(m["link"])
        self.videos, self.dir = m["videos"], Path(folder)
        self.locks = {v: threading.Lock() for v in self.videos}
        self.want, self.wake = [], threading.Condition()
        threading.Thread(target=self.worker, daemon=True).start()

    def path(self, v):
        return self.dir / v / f"{v}_path_and_objects.mp4"

    def get(self, v):
        """Path of the video, fetched if it is not here yet. OSError if that is not possible now."""
        i, p = self.videos[v], self.path(v)
        with self.locks[v]:
            if p.is_file() and p.stat().st_size == i["bytes"]:
                return p
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp, h = p.with_suffix(".part"), hashlib.sha256()
            url = f"{self.base}/index.php?" + urllib.parse.urlencode(dict(rm="box_download_shared_file", shared_name=self.name, file_id="f_" + i["id"]))
            with urllib.request.urlopen(urllib.request.Request(url, headers=HEAD), timeout=30) as r, open(tmp, "wb") as f:
                n = 0
                while (b := r.read(1 << 18)) and n <= i["bytes"]:
                    f.write(b); h.update(b); n += len(b)
            if h.hexdigest() != i["sha256"]:
                tmp.unlink(missing_ok=True)
                raise OSError("Box did not send the video. Is the shared link still active?")
            os.utime(tmp, (i["mtime"], i["mtime"]))
            os.replace(tmp, p)
            return p

    def ahead(self, todo):
        with self.wake:
            self.want = [v for v in todo if v in self.videos][:AHEAD + 1]
            self.wake.notify()

    def worker(self):
        while True:
            with self.wake:
                while not self.want:
                    self.wake.wait()
                v = self.want.pop(0)
                near = set(self.want) | {v}
            try:
                self.get(v)
                self.tidy(near)
            except (OSError, ValueError) as e:
                print(f"  Box     : video {v} not fetched yet ({e})", flush=True)
                time.sleep(3)

    def tidy(self, near):
        """Only the newest videos stay on disk; an older one is fetched again if needed."""
        have = sorted((p for p in self.dir.glob("*/*_path_and_objects.mp4")), key=lambda p: p.stat().st_ctime)
        for p in have[:-KEEP]:
            if p.parent.name not in near:
                try:
                    p.unlink()
                except OSError:         # being read (Windows)
                    pass
