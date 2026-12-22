"""Drive the real helper over its production wire; save each stretch unchanged."""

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
loss = "--device-loss" in sys.argv[3:]
result = dict(started=False, ended=False, clean_stop=False)


def notice(title, message):
    print(f"::notice title={title}::{message}", flush=True)


def record(pid, stderr):
    events = queue.Queue()
    helper = subprocess.Popen(
        ["build/electron/mindroom-meeting-helper", str(os.getpid()), "/dev/null"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True,
    )

    def read():
        for line in helper.stdout:
            events.put(line)
        events.put(None)

    threading.Thread(target=read, daemon=True).start()
    counts = {"self": 0, "remote": 0}
    peaks = {"micLevel": 0, "remoteLevel": 0}
    offer = str(uuid.uuid4())

    def send(kind, **fields):
        helper.stdin.write(json.dumps(dict(type=kind, **fields)) + "\n")
        helper.stdin.flush()

    def wait_for(kind, seconds, log):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                line = events.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if line is None:
                raise RuntimeError(f"Helper exited while waiting for {kind}: {helper.poll()}")
            event = json.loads(line)
            event_kind = event["type"]
            if event_kind == "audio-stretch":
                source = event["source"]
                counts[source] += 1
                path = evidence / source / f"{event['startedAtMs']}-{counts[source]:02}.wav"
                path.write_bytes(base64.b64decode(event.pop("wavBase64"), validate=True))
                event["path"] = str(path.relative_to(evidence))
            log.write(json.dumps(event) + "\n")
            log.flush()
            if event_kind == "telemetry":
                for key in peaks:
                    peaks[key] = max(peaks[key], event[key])
            if event_kind in {"status", "session-started", "session-ended", "prompt-dismissed", "capture-error", "session-paused"}:
                notice("Native helper", json.dumps(event))
            if event_kind in {"prompt-dismissed", "capture-error"} or (event_kind == "session-ended" and kind != event_kind):
                raise RuntimeError(f"Unexpected helper event: {event}")
            if event_kind == kind:
                return event
        if kind is not None:
            raise TimeoutError(f"Helper did not emit {kind} within {seconds}s")
        return None

    try:
        with (evidence / "helper.jsonl").open("w") as log:
            send("configure", watcherEnabled=False, offerId=offer, defaultDestinationId="fixture",
                 destinations=[dict(id="fixture", label="Fixture transcript", personal=True)])
            send("prompt-manual", pid=pid)
            click = subprocess.run([str(work / "click"), str(helper.pid), "Transcribe"],
                                   capture_output=True, text=True, timeout=30)
            (evidence / "ax.txt").write_text(click.stdout + click.stderr)
            notice("Native consent", " | ".join(click.stdout.splitlines()))
            if click.returncode:
                wait_for(None, 1, log)  # Drain a possible prompt-dismissed or capture-error for diagnostics.
                click.check_returncode()
            started = wait_for("session-started", 20, log)
            result["started"] = True
            assert started["destinationId"] == "fixture", started
            assert started["offerId"] == offer and started["pid"] == pid and started["manual"], started
            if loss:
                wait_for(None, 6, log)
                subprocess.run(["sudo", "rm", "-rf", "/Library/Audio/Plug-Ins/HAL/Meeting Audio.driver"],
                               check=True, timeout=8)
                subprocess.run(["sudo", "killall", "coreaudiod"], check=True, timeout=8)
                paused = wait_for("session-paused", 12, log)
                result["paused"] = paused["paused"]
                assert paused["paused"], paused
            else:
                wait_for(None, 20, log)
            send("stop", sessionId=started["sessionId"])
            ended = wait_for("session-ended", 10, log)
            result["ended"] = True
            assert ended["reason"] == "user-stop" and ended["errorCode"] is None, ended
            result["clean_stop"] = True
            send("quit")
            assert helper.wait(timeout=5) == 0
    finally:
        result.update(counts)
        notice("Captured lanes", f"stretches={counts}; peak telemetry={peaks}")
        if helper.poll() is None:
            helper.terminate()
            try:
                helper.wait(timeout=5)
            except subprocess.TimeoutExpired:
                helper.kill()
                helper.wait(timeout=5)


def run():
    for source in ("self", "remote"):
        (evidence / source).mkdir(parents=True, exist_ok=True)
    ready = work / "meeting.pid"
    ready.unlink(missing_ok=True)
    player_log = evidence / "player.stderr"
    player_log.touch()
    subprocess.run(["open", "-n", "--stderr", str(player_log), str(work / "Test Meeting.app"),
                    "--args", str(ready)], check=True, timeout=10)
    for _ in range(100):
        if ready.exists():
            break
        time.sleep(0.1)
    if not ready.exists():
        raise RuntimeError("Test Meeting did not start CoreAudio playback; see player.stderr")
    pid = int(ready.read_text())
    try:
        notice("Playback app", f"Test Meeting launched via open; pid={pid}")
        with (evidence / "helper.stderr").open("w") as stderr:
            record(pid, stderr)
    finally:
        os.kill(pid, signal.SIGTERM)

try:
    run()
except Exception as error:
    result["error"] = str(error)
    raise
finally:
    (evidence / "capture.json").write_text(json.dumps(result) + "\n")
