"""Transcribe both recorder lanes offline and check for speech isolation."""

import re
import subprocess
import sys
from pathlib import Path

model, evidence = map(Path, sys.argv[1:])
markers = {"self": ("purple penguin", "velvet suitcase"), "remote": ("golden otter", "silver spoons")}
results = {}
for lane in markers:
    folder = evidence / lane
    files = sorted(folder.glob("*.wav"))
    if files:
        with (folder / "whisper.log").open("w") as log:
            subprocess.run(["whisper-cli", "-m", str(model), "-l", "en", "-t", "4", "-ng", "-nt", "-otxt",
                            *(str(path) for path in files)], stdout=log, stderr=subprocess.STDOUT,
                           check=True, timeout=120)
    transcript = " ".join(path.with_suffix(".wav.txt").read_text().strip() for path in files)
    (evidence / f"{lane}.txt").write_text(transcript + "\n")
    print(f"::notice title=Whisper {lane}::{len(files)} stretches: {transcript or '(empty)'}", flush=True)
    results[lane] = re.sub(r"[^a-z]+", " ", transcript.lower())

for lane, other in (("self", "remote"), ("remote", "self")):
    for phrase in markers[lane]:
        assert phrase in results[lane], f"{lane} did not contain {phrase!r}"
        assert phrase not in results[other], f"{phrase!r} leaked from {lane} into {other}"
