"""Interleave four fixed graphs on one Mac; score only when the independent speaker witness was live."""

import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

work = Path(sys.argv[1])
evidence = work / "evidence"
variants = {"V0": 44100, "V1": 48000, "V2": 44100, "V3": 44100}


def save(path, obj):
    path.write_text(json.dumps(obj) + "\n")


def load(path):
    return json.loads(path.read_text()) if path.exists() else {}


def notice(title, text):
    print(f"::notice title={title}::" + text.replace("%", "%25").replace("\n", "%0A"), flush=True)


def loadavg():
    return tuple(round(x, 2) for x in os.getloadavg())


def exercise():
    for rep in range(1, 7):
        for variant, output in variants.items():
            take = evidence / f"{rep:02}-{variant}"
            take.mkdir()
            status = {"repeat": rep, "variant": variant, "output_rate": output, "load_before": loadavg()}
            try:
                with (take / "output.txt").open("w") as log:
                    subprocess.run([str(work / "devices"), f"--output-{output // 1000}"],
                                   stdout=log, stderr=subprocess.STDOUT, check=True, timeout=10)
                time.sleep(0.7)  # Old fixture process has exited; let HAL settle on the chosen default.
                with (take / "record.log").open("w") as log:
                    status["record_status"] = subprocess.run(
                        [sys.executable, "e2e/mac-meeting/record.py", str(work), str(take), "variant",
                         str(work / variant.lower() / "mindroom-meeting-helper")], stdout=log, stderr=subprocess.STDOUT,
                        timeout=95,
                    ).returncode
            except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
                status["error"] = str(error)
            status["load_after"] = loadavg()
            save(take / "take.json", status)
            print(f'{take.name}: {status}', flush=True)


def stamp_ms(line):
    # The unified log command uses GMT and compact timestamps.
    return int(dt.datetime.fromisoformat(line[:23]).replace(tzinfo=dt.timezone.utc).timestamp() * 1000)


def unified_events():
    overloads, witness = {}, []
    rx_over = re.compile(r'mindroom-meeting-helper\[(\d+):[^]]+\].*skipping cycle due to overload')
    rx_witness = re.compile(r'MindRoom fixture speaker rate=(\d+) callbacks=(\d+) audible=(\d+)')
    with (evidence / 'coreaudio.log').open() as log:
        for line in log:
            if match := rx_over.search(line):
                overloads.setdefault(int(match[1]), []).append(stamp_ms(line))
            elif match := rx_witness.search(line):
                witness.append((stamp_ms(line), *map(int, match.groups())))
    return overloads, witness


def score(take, overloads, speaker):
    details = load(take / 'take.json')
    capture = load(take / 'capture.json')
    trace = (take / 'helper.stderr').read_text(errors='replace') if (take / 'helper.stderr').exists() else ''
    variant = details['variant']
    output = details['output_rate']
    start = capture.get('start_ms', float('inf'))
    stop = capture.get('stop_ms', 0)
    last = capture.get('last_remote_ms')
    player_path = take / 'player.jsonl'
    player = [json.loads(row) for row in player_path.read_text().splitlines()] if player_path.exists() else []
    in_take = [row for row in player if start <= row['atMs'] <= stop]
    route = len(in_take) >= 10 and all(row['playing'] and any(
        device['rate'] == output and device['id'] in row['processOutputs'] and device['running'] == 1
        for device in row['outputs']) for row in in_take)
    starts = trace.splitlines().count('replay: graph started')
    attempts = trace.splitlines().count('replay: graph attempt')
    graph = bool(details.get('record_status') == 0 and capture.get('ended') and capture.get('clean_stop')
                 and starts == attempts == 1 and f'variant={variant}' in trace and capture.get('self'))
    tap = sorted(set(map(int, re.findall(r'tapFormat=<AVAudioFormat [^:]+:\s+\d+ ch,\s+(\d+) Hz', trace))))
    delivered = sorted(set(map(int, re.findall(r'virtual=\[<AVAudioFormat [^:]+:\s+\d+ ch,\s+(\d+) Hz', trace))))
    window = [at for at, rate, _, audible in speaker if start <= at <= stop and rate == output and audible > 0]
    # SpeakerProbe reports the preceding one-second interval. Require at least one entire later
    # interval after loss; this avoids calling a silent end of the fixture a tap failure.
    witness_late = [at for at in window if at > (last if last is not None else start) + 1000]
    stamp = [at for at in overloads.get(capture.get('helper_pid'), []) if capture.get('helper_spawn_ms', 0) <= at <= stop]
    valid = graph and route and len(window) >= 3 and len(tap) == len(delivered) == 1
    # A matched-rate test must actually match at the tap and at the aggregate input.
    if variant == 'V1':
        valid = valid and tap == delivered == [48000]
    if variant == 'V3':
        valid = valid and 'main clock output=' in trace
    status = ('pass' if capture.get('tail_ok') else 'death' if witness_late else 'invalid') if valid else 'invalid'
    death_delta = None
    death_from_start = None
    if status == 'death':
        # If no tap sample was ever audible, the onset is left-censored at session start.
        death_from_start = last - start if last is not None else 0
        if stamp:
            death_delta = (last if last is not None else start) - stamp[0]
    return dict(details, status=status, graph_starts=starts, graph_attempts=attempts, tap_rates=tap,
                captured_rates=delivered, validated_route=route, speaker_windows=len(window),
                speaker_windows_after_loss=len(witness_late), overload_count=len(stamp), overloads_ms=stamp,
                silent_tail_ms=capture.get('tail_ms'), last_signal_from_start_ms=death_from_start,
                last_signal_minus_first_overload_ms=death_delta, onset_left_censored=status == 'death' and last is None)


def summarize():
    overloads, witness = unified_events()
    takes = [score(path, overloads, witness) for path in sorted(evidence.glob('[0-9][0-9]-V?'))]
    save(evidence / 'results.json', takes)
    rows = ['Variant | Valid/6 | Continuous | Tap deaths | Invalid | Tap/input Hz | HAL overloads per take | Death proxy minus first overload (ms)',
            '--- | ---: | ---: | ---: | ---: | --- | --- | ---']
    for variant in variants:
        group = [take for take in takes if take['variant'] == variant]
        passed = sum(take['status'] == 'pass' for take in group)
        deaths = [take for take in group if take['status'] == 'death']
        rates = sorted({(tuple(take['tap_rates']), tuple(take['captured_rates'])) for take in group})
        offsets = [f'{"<=" if take["onset_left_censored"] else ""}{take["last_signal_minus_first_overload_ms"]}'
                   if take['last_signal_minus_first_overload_ms'] is not None else 'no overload' for take in deaths]
        rows.append(f'{variant} | {passed + len(deaths)}/6 | {passed} | {len(deaths)} | {6-passed-len(deaths)} | {rates} | '
                    f'{[take["overload_count"] for take in group]} | {offsets}')
    table = '\n'.join(rows)
    (evidence / 'summary.txt').write_text(table + '\n')
    print(table, flush=True)
    notice('Interleaved tap A/B/C/D', table)
    notices = [f'{d["repeat"]}/{d["variant"]} {d["status"]} load={d["load_before"]}->{d["load_after"]} '
               f'overloads={d["overload_count"]} tail={d["silent_tail_ms"]} delta={d["last_signal_minus_first_overload_ms"]}'
               for d in takes]
    notice('Per-take load and overloads', '\n'.join(notices))
    return 0 if len(takes) == 24 and all(d['status'] == 'pass' for d in takes) else 1


if '--summarize' in sys.argv:
    sys.exit(summarize())
exercise()
