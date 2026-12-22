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


def rows_from(path):
    return [json.loads(row) for row in read(path).splitlines()]


def run(script, folder, *args):
    print(f"== {folder.name} / {script} ==", flush=True)
    try:
        return subprocess.run([sys.executable, f"e2e/mac-meeting/{script}.py", *map(str, args)],
                              timeout=410 if script == "transcribe" else 145).returncode == 0
    except subprocess.TimeoutExpired:
        print("Child process timed out", flush=True)
        return False


def yn(value):
    return "yes" if value else "no"


def notice(title, value):
    print(f"::notice title={title}::" + value.replace("%", "%25").replace("\n", "%0A"), flush=True)


def take(name, mode):
    folder = evidence / name
    folder.mkdir(parents=True)
    captured = run("record", folder, work, folder, mode)
    capture = load(folder / "capture.json")
    stderr = read(folder / "helper.stderr").splitlines()
    return folder, captured, capture, stderr


rows = []
complete = []
for number in range(1, 6):
    folder, captured, capture, stderr = take(f"take-{number}", "normal")
    starts = stderr.count("replay: graph started")
    attempts = stderr.count("replay: graph attempt")
    verified = run("transcribe", folder, work / "ggml-small.en.bin", folder)
    whisper = load(folder / "whisper.json")
    passed = captured and verified and starts == attempts == 1 and capture.get("tail_ok", False)
    complete.append(passed)
    probe = capture.get("probe")
    retried = "-" if probe is None else "not started" if not probe.get("started") else yn(probe.get("remote_samples"))
    rows.append([str(number), yn(capture.get("started")), str(capture.get("self", 0)),
                 str(capture.get("remote", 0)), f"{starts}/{attempts}", yn(capture.get("ended")),
                 yn(whisper.get("self")), yn(whisper.get("remote")), str(capture.get("tail_ms", "-")),
                 yn(capture.get("tail_ok")), retried, yn(passed)])

columns = ["take", "started", "mic stretches", "remote stretches", "graph starts/attempts", "ended <=10s",
           "mic only full", "remote only full", "remote tail ms", "tail <=4s", "same PID probe signal", "pass"]
widths = [max(map(len, group)) for group in zip(columns, *rows)]
table = "\n".join(" | ".join(field.ljust(width) for field, width in zip(row, widths)) for row in [columns, *rows])
table += f"\n{sum(complete)}/5 complete"
(evidence / "summary.txt").write_text(table + "\n")
print(table, flush=True)
notice("Recorder replay", table)

folder, captured, capture, stderr = take("output-switch", "switch")
run("transcribe", folder, work / "ggml-small.en.bin", folder)
whisper = load(folder / "whisper.json")
phases = {phase: all(whisper.get(phase, {}).get(lane) for lane in ("self", "remote")) for phase in ("before", "after")}
closes = [i for i, line in enumerate(stderr) if "close flushing=" in line]
starts = stderr.count("replay: graph started")
flush_ok = starts == 1
if starts == 2 and len(closes) >= 2:
    closed = stderr[closes[0]]
    tail = stderr[closes[0] + 1:closes[1]]
    flush_ok = "flushing=true" in closed and all(f"{key}Pending=true" not in closed or
                                                any(f"flush {lane} " in line for line in tail)
                                                for key, lane in (("mic", "self"), ("remote", "remote")))
player_moved = any(row["atMs"] >= capture.get("switch_done_ms", float("inf")) and
                   any(output["id"] in row["processOutputs"] and output["rate"] == 48000 for output in row["outputs"])
                   for row in rows_from(folder / "player.jsonl"))
result = dict(default_48="at 48000.0" in read(folder / "switch.txt"), player_moved=player_moved,
              graph_starts=starts, before=phases["before"], after=phases["after"], pending_flush_ok=flush_ok,
              ended=captured)
result["pass"] = all(value for key, value in result.items() if key != "graph_starts") and starts in (1, 2)
(folder / "switch-result.json").write_text(json.dumps(result) + "\n")
notice("Output switch", str(result))
complete.append(result["pass"])

if "--device-loss" in sys.argv[2:]:
    folder, captured, capture, _ = take("device-loss", "loss")
    ok = captured and capture.get("paused", False)
    notice("Device loss", f"paused={yn(capture.get('paused'))}; clean stop={yn(capture.get('clean_stop'))}")
    complete.append(ok)
sys.exit(0 if all(complete) else 1)
