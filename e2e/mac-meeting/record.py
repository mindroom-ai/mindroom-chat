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

work, evidence = map(Path, sys.argv[1:])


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
            if event_kind in {"status", "session-started", "session-ended", "prompt-dismissed", "capture-error"}:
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
            send("configure", watcherEnabled=False, offerId=offer, defaultDestinationId=None,
                 destinations=[dict(id="alternate", label="Alternate room", personal=False),
                               dict(id="fixture", label="Fixture transcript", personal=False)])
            send("prompt-manual", pid=None)
            args = [str(work / "click"), str(helper.pid), "Transcribe", "Select an app", f"Test Meeting ({pid})",
                    "Choose who can read them", "Shared · Fixture transcript"]
            with (evidence / "ax.txt").open("w") as ax:
                try:
                    click = subprocess.run(args, stdout=ax, stderr=subprocess.STDOUT, timeout=50)
                finally:
                    summary = (evidence / "ax.txt").read_text().split("Prompt AX dump:", 1)[0]
                    notice("Native consent", " | ".join(summary.splitlines())[:3800])
            if click.returncode:
                wait_for(None, 1, log)  # Drain a possible prompt-dismissed or capture-error for diagnostics.
                click.check_returncode()
            started = wait_for("session-started", 20, log)
            assert started["offerId"] == offer and started["pid"] == pid and started["manual"], started
            assert started["destinationId"] == "fixture", started
            wait_for(None, 25, log)
            send("stop", sessionId=started["sessionId"])
            try:
                ended = wait_for("session-ended", 10, log)
            except TimeoutError:
                with (evidence / "stop-sample.log").open("w") as dump:
                    try:
                        subprocess.run(["sample", str(helper.pid), "3", "-file", str(evidence / "stop-sample.txt")],
                                       stdout=dump, stderr=subprocess.STDOUT, timeout=20)
                    except subprocess.TimeoutExpired:
                        dump.write("sample timed out\n")
                raise
            assert ended["reason"] == "user-stop" and ended["errorCode"] is None, ended
            send("quit")
            assert helper.wait(timeout=5) == 0
    finally:
        notice("Captured lanes", f"stretches={counts}; peak telemetry={peaks}")
        if helper.poll() is None:
            helper.terminate()
            try:
                helper.wait(timeout=5)
            except subprocess.TimeoutExpired:
                helper.kill()
                helper.wait(timeout=5)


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
    sys.exit("Test Meeting did not start CoreAudio playback; see player.stderr")
pid = int(ready.read_text())
try:
    notice("Playback app", f"Test Meeting launched via open; pid={pid}")
    with (evidence / "helper.stderr").open("w") as stderr:
        record(pid, stderr)
finally:
    os.kill(pid, signal.SIGTERM)
