"""Start the hazard study:   python3 run.py      (Windows: py run.py)

The first start sets up a private Python environment in this folder (.venv).
The videos come from Box while you rate. Nothing is installed outside this folder."""
import hashlib, os, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
VENV = HERE / ".venv"
PY = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
REQ, MARK = HERE / "requirements.txt", VENV / ".ready"


def stop(msg):
    sys.exit("\n  " + msg.replace("\n", "\n  ") + "\n")


def setup():
    want = hashlib.sha256(REQ.read_bytes()).hexdigest()
    if PY.exists() and MARK.exists() and MARK.read_text() == want:
        return
    print("\n  First start: setting up (once, needs internet)...\n", flush=True)
    r = subprocess.run([sys.executable, "-m", "venv", "--clear", str(VENV)])
    if r.returncode:
        stop("Could not create the Python environment.\nOn Ubuntu/Debian run:  sudo apt install python3-venv   and try again.")
    if subprocess.run([str(PY), "-m", "pip", "install", "-q", "--disable-pip-version-check", "-r", str(REQ)]).returncode:
        stop("Could not download the Python packages. Check your internet connection and try again.")
    MARK.write_text(want)


def main():
    if sys.version_info < (3, 9):
        stop("Python 3.9 or newer is needed: https://www.python.org/downloads/")
    if not (HERE / "videos.json").is_file():
        stop("videos.json is missing: the study team still has to add the Box link (make_repo.sh --videos-url).")
    setup()
    try:
        sys.exit(subprocess.call([str(PY), str(HERE / "annotator" / "app.py"), *sys.argv[1:]]))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
