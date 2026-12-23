"""Drive native Transcribe. Probe remote dropouts before touching the playback app."""

import base64
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

work, evidence = map(Path, sys.argv[1:3])
mode = sys.argv[3] if len(sys.argv) > 3 else "normal"
binary = sys.argv[4] if len(sys.argv) > 4 else "build/electron/mindroom-meeting-helper"
# The fixture deliberately pads each loop with 3 s of silence. Allow one extra second for speech edges/metering.
MAX_REMOTE_GAP_MS = 4000


def clock():
    return time.time_ns() // 1_000_000


def record(pid, folder, kind):
    for lane in ("self", "remote"):
        (folder / lane).mkdir(parents=True, exist_ok=True)
    result = dict(pid=pid, started=False, ended=False, clean_stop=False, self=0, remote=0)
    remote_times = []
    events = queue.Queue()
    offer = str(uuid.uuid4())

    with (folder / "helper.stderr").open("w") as stderr, (folder / "helper.jsonl").open("w") as log:
        helper = subprocess.Popen(
            [binary, str(os.getpid()), "/dev/null"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True,
        )

        result.update(helper_pid=helper.pid, helper_spawn_ms=clock())

        def read():
            for line in helper.stdout:
                events.put((clock(), line))
            events.put((clock(), None))

        threading.Thread(target=read, daemon=True).start()

        def send(kind, **fields):
            helper.stdin.write(json.dumps(dict(type=kind, **fields)) + "\n")
            helper.stdin.flush()

        def wait_for(kind, seconds):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                try:
                    observed, line = events.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    break
                if line is None:
                    raise RuntimeError(f"Helper exited while waiting for {kind}: {helper.poll()}")
                event = json.loads(line)
                event["observedAtMs"] = observed
                event_kind = event["type"]
                if event_kind == "audio-stretch":
                    source = event["source"]
                    result[source] += 1
                    path = folder / source / f"{event['startedAtMs']}-{result[source]:02}.wav"
                    path.write_bytes(base64.b64decode(event.pop("wavBase64"), validate=True))
                    event["path"] = str(path.relative_to(folder))
                log.write(json.dumps(event) + "\n")
                log.flush()
                if event_kind == "telemetry" and event["remoteLevel"] > 0.01:
                    remote_times.append(observed)
                if event_kind in {"session-started", "session-ended", "prompt-dismissed", "capture-error", "session-paused"}:
                    print(f"{folder.name}: {event}", flush=True)
                if event_kind in {"prompt-dismissed", "capture-error"} or (event_kind == "session-ended" and kind != event_kind):
                    raise RuntimeError(f"Unexpected helper event: {event}")
                if event_kind == kind:
                    return event
            if kind is not None:
                raise TimeoutError(f"Helper did not emit {kind} within {seconds}s")
            return None

        try:
            send("configure", watcherEnabled=False, offerId=offer, defaultDestinationId="fixture",
                 destinations=[dict(id="fixture", label="Fixture transcript", personal=True)])
            send("prompt-manual", pid=pid)
            click = subprocess.run([str(work / "click"), str(helper.pid), "Transcribe"],
                                   capture_output=True, text=True, timeout=30)
            (folder / "ax.txt").write_text(click.stdout + click.stderr)
            if click.returncode:
                wait_for(None, 1)
                click.check_returncode()
            started = wait_for("session-started", 20)
            result.update(started=True, start_ms=started["observedAtMs"])
            assert started["destinationId"] == "fixture", started
            assert started["offerId"] == offer and started["pid"] == pid and started["manual"], started
            if kind == "loss":
                wait_for(None, 6)
                subprocess.run(["sudo", "rm", "-rf", "/Library/Audio/Plug-Ins/HAL/Meeting Audio.driver"],
                               check=True, timeout=8)
                subprocess.run(["sudo", "killall", "coreaudiod"], check=True, timeout=8)
                result["paused"] = wait_for("session-paused", 12)["paused"]
                assert result["paused"]
            elif kind in ("switch", "mic-rate", "mic-rate-down"):
                if kind.startswith("mic-rate"):
                    wait_for(None, 10)
                    # Switch during qualified mic speech when possible, not just between phrases.
                    deadline = time.monotonic() + 7
                    hot = 0
                    while time.monotonic() < deadline and hot < 5:
                        try:
                            sample = wait_for("telemetry", max(0.1, deadline - time.monotonic()))
                        except TimeoutError:
                            break
                        hot = hot + 1 if sample["micLevel"] > 0.16 else 0
                else:
                    wait_for(None, 12)
                result["switch_ms"] = clock()
                device_arg = {"mic-rate": "--mic-48", "mic-rate-down": "--mic-44", "switch": "--output-48"}[kind]
                switched = subprocess.run([str(work / "devices"), device_arg], check=True, capture_output=True, text=True, timeout=8)
                (folder / "switch.txt").write_text(switched.stdout + switched.stderr)
                result["switch_done_ms"] = clock()
                wait_for(None, 16 if kind.startswith("mic-rate") else 14)
            else:
                wait_for(None, 6 if kind == "probe" else 20)
            result["stop_ms"] = clock()
            send("stop", sessionId=started["sessionId"])
            ended = wait_for("session-ended", 10)
            result["ended"] = ended["observedAtMs"] <= result["stop_ms"] + 10_000
            assert ended["reason"] == "user-stop" and ended["errorCode"] is None, ended
            result["clean_stop"] = True
            send("quit")
            assert helper.wait(timeout=5) == 0
        except Exception as error:
            result["error"] = str(error)
            print(f"{folder.name}: {error}", flush=True)
        finally:
            if helper.poll() is None:
                helper.terminate()
                try:
                    helper.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    helper.kill()
                    helper.wait(timeout=5)
            if "stop_ms" in result:
                hits = [ms for ms in remote_times if result["start_ms"] <= ms <= result["stop_ms"]]
                boundaries = [result["start_ms"], *hits, result["stop_ms"]]
                result.update(remote_samples=len(hits), last_remote_ms=hits[-1] if hits else None,
                              tail_ms=result["stop_ms"] - hits[-1] if hits else None,
                              max_remote_gap_ms=max(b - a for a, b in zip(boundaries, boundaries[1:])))
                result["tail_ok"] = bool(hits and result["tail_ms"] <= MAX_REMOTE_GAP_MS)
            (folder / "capture.json").write_text(json.dumps(result) + "\n")
    return result


evidence.mkdir(parents=True, exist_ok=True)
ready = evidence / "meeting.pid"
player_stderr = evidence / "player.stderr"
player_stderr.touch()
subprocess.run(["open", "-n", "--stderr", str(player_stderr), str(work / "Test Meeting.app"),
                "--args", str(ready), str(evidence / "player.jsonl")], check=True, timeout=10)
for _ in range(100):
    if ready.exists():
        break
    time.sleep(0.1)
if not ready.exists():
    sys.exit("Test Meeting did not start CoreAudio playback; see player.stderr")
pid = int(ready.read_text())
try:
    result = record(pid, evidence, mode)
    if mode == "normal" and result.get("started") and not result.get("tail_ok"):
        probe = record(pid, evidence / "same-player-probe", "probe")
        result["probe"] = {key: probe.get(key) for key in ("pid", "started", "ended", "remote", "remote_samples", "error")}
        (evidence / "capture.json").write_text(json.dumps(result) + "\n")
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    if mode == "switch":
        subprocess.run([str(work / "devices"), "--output-44"], check=True, capture_output=True, timeout=8)
sys.exit(0 if result["clean_stop"] and result["ended"] and "error" not in result else 1)
