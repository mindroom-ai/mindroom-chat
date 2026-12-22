"""Transcribe both recorder lanes offline and check for speech isolation in each capture phase."""

import json
import re
import subprocess
import sys
from pathlib import Path

model, evidence = map(Path, sys.argv[1:])
markers = {"self": ("purple penguin", "velvet suitcase"), "remote": ("golden otter", "silver spoons")}
sentences = {"self": "the purple penguin carries a velvet suitcase",
             "remote": "the golden otter juggles seven silver spoons"}
by_lane = {lane: sorted((evidence / lane).glob("*.wav")) for lane in markers}
for lane, files in by_lane.items():
    if files:
        with (evidence / lane / "whisper.log").open("w") as log:
            subprocess.run(["whisper-cli", "-m", str(model), "-l", "en", "-t", "4", "-ng", "-nt", "-otxt",
                            *(str(path) for path in files)], stdout=log, stderr=subprocess.STDOUT,
                           check=True, timeout=195)


def verify(phase, paths):
    results = {}
    for lane, files in paths.items():
        transcript = " ".join(path.with_suffix(".wav.txt").read_text().strip() for path in files)
        prefix = f"{phase}-" if phase else ""
        (evidence / f"{prefix}{lane}.txt").write_text(transcript + "\n")
        print(f"Whisper {phase} {lane}: {len(files)} stretches: {transcript or '(empty)'}", flush=True)
        results[lane] = re.sub(r"[^a-z]+", " ", re.sub(r"\b7\b", "seven", transcript.lower()))
    return {lane: sentences[lane] in results[lane] and all(phrase not in results[other] for phrase in markers[lane])
            for lane, other in (("self", "remote"), ("remote", "self"))}


isolated = verify("", by_lane)
capture_file = evidence / "capture.json"
capture = json.loads(capture_file.read_text()) if capture_file.exists() else {}
if "switch_ms" in capture:
    phases = {phase: {lane: [] for lane in markers} for phase in ("before", "after")}
    for line in (evidence / "helper.jsonl").read_text().splitlines():
        event = json.loads(line)
        if event["type"] != "audio-stretch":
            continue
        start = event["startedAtMs"]
        if start + event["durationMs"] <= capture["switch_done_ms"]:
            phases["before"][event["source"]].append(evidence / event["path"])
        elif start >= capture["switch_ms"]:
            phases["after"][event["source"]].append(evidence / event["path"])
    isolated.update({phase: verify(phase, paths) for phase, paths in phases.items()})
(evidence / "whisper.json").write_text(json.dumps(isolated) + "\n")
sys.exit(0 if isolated['self'] and isolated['remote'] else 1)
