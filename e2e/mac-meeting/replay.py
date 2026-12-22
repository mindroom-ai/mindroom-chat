"""Run all takes even on a broken recorder; retain per-take logs and verify offline."""

import json
import subprocess
import sys
from pathlib import Path

work = Path(sys.argv[1])
evidence = work / "evidence"


def read(path):
    return path.read_text(errors="replace") if path.exists() else ""


def load(path):
    return json.loads(read(path) or "{}")


def run(script, folder, *args):
    print(f"== {folder.name} / {script} ==", flush=True)
    try:
        return subprocess.run([sys.executable, f"e2e/mac-meeting/{script}.py", *map(str, args)],
                              timeout=180).returncode == 0
    except subprocess.TimeoutExpired:
        print("Child process timed out", flush=True)
        return False


def yn(value):
    return "yes" if value else "no"


rows = []
complete = []
for take in range(1, 6):
    folder = evidence / f"take-{take}"
    folder.mkdir(parents=True)
    captured = run("record", folder, work, folder)
    capture = load(folder / "capture.json")
    stderr = read(folder / "helper.stderr").splitlines()
    starts = stderr.count("replay: graph started")
    attempts = stderr.count("replay: graph attempt")
    verified = run("transcribe", folder, work / "ggml-small.en.bin", folder)
    whisper = load(folder / "whisper.json")
    passed = captured and verified and starts == attempts == 1
    complete.append(passed)
    rows.append([str(take), yn(capture.get("started")), str(capture.get("self", 0)),
                 str(capture.get("remote", 0)), f"{starts}/{attempts}", yn(capture.get("ended")),
                 yn(whisper.get("self")), yn(whisper.get("remote")), yn(passed)])

columns = ["take", "started", "mic stretches", "remote stretches", "graph starts/attempts", "ended <=10s",
           "mic only full", "remote only full", "pass"]
widths = [max(map(len, group)) for group in zip(columns, *rows)]
table = "\n".join(" | ".join(field.ljust(width) for field, width in zip(row, widths)) for row in [columns, *rows])
table += f"\n{sum(complete)}/5 complete"
(evidence / "summary.txt").write_text(table + "\n")
print(table, flush=True)
print("::notice title=Recorder replay::" + table.replace("%", "%25").replace("\n", "%0A"), flush=True)

# Keep the destructive check separate from the comparison; run it once after a green job.
if all(complete) and "--device-loss" in sys.argv[2:]:
    folder = evidence / "device-loss"
    folder.mkdir()
    ok = run("record", folder, work, folder, "--device-loss")
    result = load(folder / "capture.json")
    print(f"::notice title=Device loss::paused={yn(result.get('paused'))}; clean stop={yn(result.get('clean_stop'))}", flush=True)
    complete.append(ok)
sys.exit(0 if all(complete) else 1)
