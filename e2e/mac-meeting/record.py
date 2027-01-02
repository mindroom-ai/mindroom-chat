"""Record one native consented take and check the helper's PCM, not its meters."""

import base64
import contextlib
import json
import math
import os
import queue
import signal
import struct
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path

RATE, WINDOW_MS = 16000, 50
FRAMES = RATE * WINDOW_MS // 1000
# Hz, period ms, burst ms. Tones clear the level gate; the virtual speaker is not an echo-gated route.
# The 1.1/1.4 s gaps and 15 s take are below the 1.5 s/25 s cuts, so a second stretch signals an interruption.
LANES = {'self': (740, 2000, 900), 'remote': (1380, 2500, 1100)}
BASIS = {
    hz: [tuple(fn(math.tau * hz * i / RATE) for i in range(FRAMES)) for fn in (math.cos, math.sin)]
    for hz, _, _ in LANES.values()
}


def check_lane(lane, stretch, start_ms, stop_ms):
    at, path = stretch
    start_ms, stop_ms = start_ms + 500, stop_ms - 500
    own, period, burst = LANES[lane]
    other = next(hz for hz in BASIS if hz != own)
    slots = set()
    with wave.open(str(path), 'rb') as wav:
        assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (RATE, 1, 2), path
        while len(raw := wav.readframes(FRAMES)) == FRAMES * 2:
            at += WINDOW_MS
            pcm = struct.unpack(f'<{FRAMES}h', raw)
            energy = sum(x * x for x in pcm)
            if energy < FRAMES * 328**2:
                continue

            def fraction(hz):
                return 2 * sum(sum(x * y for x, y in zip(pcm, basis))**2 for basis in BASIS[hz]) / (FRAMES * energy)

            assert fraction(other) < 0.10, f'{lane}: found other lane frequency ({other} Hz) in {path.name}'
            if fraction(own) >= 0.75:
                slots.add((at - WINDOW_MS // 2 - start_ms) // WINDOW_MS)

    # Every full period must contain almost a burst of its own tone, regardless of phase.
    length, width, expected = [ms // WINDOW_MS for ms in (stop_ms - start_ms, period, burst)]
    assert length >= width, 'Take too short'
    present = [int(i in slots) for i in range(length)]
    worst = min(sum(present[i:i + width]) for i in range(length - width + 1))
    print(f'{lane}: {sum(present) * WINDOW_MS} ms of {own} Hz; worst period {worst}/{expected} windows', flush=True)
    assert worst >= expected - 4, f'{lane}: insufficient tone coverage ({worst}/{expected} windows in worst period)'


def record(work, evidence, player):
    events, stretches, counts = queue.Queue(), {}, dict.fromkeys(LANES, 0)
    offer = '21934719-6BF5-4B34-8EF6-5481ABEB11C4'
    with (evidence / 'helper.stderr').open('w') as stderr, (evidence / 'helper.jsonl').open('w') as log, subprocess.Popen(
        ['build/electron/mindroom-meeting-helper', str(os.getpid()), '/dev/null'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True,
    ) as helper:
        def read():
            for line in helper.stdout:
                events.put((time.monotonic(), time.time_ns() // 1_000_000, line))
            events.put((0, 0, None))

        def send(kind, **fields):
            helper.stdin.write(json.dumps(dict(type=kind, **fields)) + '\n')
            helper.stdin.flush()

        def wait_for(kind, deadline):
            while time.monotonic() < deadline:
                try:
                    tick, wall, line = events.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    break
                if line is None:
                    assert kind == 'exit', f'Helper exited while waiting for {kind}'
                    return
                event = json.loads(line)
                event_type = event['type']
                if event_type == 'audio-stretch':
                    lane = event['source']
                    counts[lane] += 1
                    path = evidence / f'{lane}-{counts[lane]}.wav'
                    path.write_bytes(base64.b64decode(event.pop('wavBase64'), validate=True))
                    stretches[lane] = event['startedAtMs'], path
                    event['file'] = path.name
                print(json.dumps(dict(event, observedAtMs=wall)), file=log, flush=True)
                assert event.get('errorCode') is None and event_type not in {
                    'capture-error', 'session-paused', 'prompt-dismissed',
                }, json.dumps(event)
                assert event_type != 'session-ended' or kind == event_type, json.dumps(event)
                if event_type == kind:
                    print(json.dumps(event), flush=True)
                    return event, tick, wall
            if kind is not None:
                raise TimeoutError(f'Helper did not emit {kind} before the deadline')

        threading.Thread(target=read, daemon=True).start()
        try:
            send('configure', watcherEnabled=False, offerId=offer, defaultDestinationId='fixture',
                 destinations=[dict(id='fixture', label='Fixture transcript', personal=True)])
            send('prompt-manual', pid=player)
            with (evidence / 'click.log').open('w') as output:
                click = subprocess.run([work / 'click', str(helper.pid)], stdout=output, stderr=output, timeout=30)
            if click.returncode:
                wait_for(None, time.monotonic() + 1)
                raise RuntimeError((evidence / 'click.log').read_text().strip())
            started, tick, start_ms = wait_for('session-started', time.monotonic() + 20)
            assert (started['pid'], started['offerId'], started['destinationId'], started['manual']) == (
                player, offer, 'fixture', True,
            ), started
            wait_for(None, tick + 15)
            stop_ms = time.time_ns() // 1_000_000
            send('stop', sessionId=started['sessionId'])
            ended, _, _ = wait_for('session-ended', time.monotonic() + 10)
            assert ended['reason'] == 'user-stop' and ended['sessionId'] == started['sessionId'], ended
            send('quit')
            wait_for('exit', time.monotonic() + 5)
            assert helper.wait(timeout=5) == 0, f'Helper exited {helper.returncode}'
        finally:
            if helper.poll() is None:
                helper.kill()
                helper.wait(timeout=5)
    for lane, count in counts.items():
        assert count == 1, f'{lane}: expected exactly one stretch, got {count}'
        check_lane(lane, stretches[lane], start_ms, stop_ms)


def main():
    work, evidence = map(Path, sys.argv[1:])
    evidence.mkdir(parents=True, exist_ok=True)
    ready = evidence / 'player.pid'
    stderr = evidence / 'player.stderr'
    stderr.touch()
    subprocess.run(['open', '-n', '--stderr', stderr, work / 'Test Meeting.app', '--args', ready], check=True, timeout=10)
    for _ in range(100):
        if ready.exists():
            break
        time.sleep(0.1)
    else:
        sys.exit('Test Meeting did not start CoreAudio playback; see player.stderr')
    player = int(ready.read_text())
    try:
        record(work, evidence, player)
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.kill(player, signal.SIGTERM)


if __name__ == '__main__':
    main()
