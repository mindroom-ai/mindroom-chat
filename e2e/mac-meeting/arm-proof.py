"""Run native arm64 takes, with the independent playback witness and same-player probes."""

import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

work = Path(sys.argv[1])
evidence = work / 'evidence'
count = int(sys.argv[2])


def load(path):
    return json.loads(path.read_text()) if path.exists() else {}


def save(path, obj):
    path.write_text(json.dumps(obj) + '\n')


def notice(title, text):
    print(f'::notice title={title}::' + text.replace('%', '%25').replace('\n', '%0A'), flush=True)


def record():
    cores = int(subprocess.check_output(['/usr/sbin/sysctl', '-n', 'hw.logicalcpu'], text=True, timeout=5))
    for number in range(1, count + 1):
        take = evidence / f'take-{number:02}'
        take.mkdir()
        info = dict(take=number, cores=cores, load_before=tuple(round(x, 2) for x in os.getloadavg()))
        try:
            with (take / 'record.log').open('w') as log:
                info['status'] = subprocess.run([sys.executable, 'e2e/mac-meeting/record.py', str(work), str(take), 'normal'],
                                                stdout=log, stderr=subprocess.STDOUT, timeout=115).returncode
        except subprocess.TimeoutExpired:
            info['error'] = 'take timed out'
        info['load_after'] = tuple(round(x, 2) for x in os.getloadavg())
        save(take / 'take.json', info)
        cap = load(take / 'capture.json')
        print(f'{info} started={cap.get("started")} tail_ms={cap.get("tail_ms")} probe={cap.get("probe")}', flush=True)


def timestamp(line):
    return int(dt.datetime.fromisoformat(line[:23]).replace(tzinfo=dt.timezone.utc).timestamp() * 1000)


def summarize():
    rx_over = re.compile(r'mindroom-meeting-helper\[(\d+):[^]]+\].*skipping cycle due to overload')
    rx_pcm = re.compile(r'MindRoom fixture speaker rate=(\d+) callbacks=(\d+) audible=(\d+)')
    all_overloads, speaker_pcm = {}, []
    with (evidence / 'coreaudio.log').open() as log:
        for line in log:
            if match := rx_over.search(line):
                all_overloads.setdefault(int(match[1]), []).append(timestamp(line))
            elif match := rx_pcm.search(line):
                speaker_pcm.append((timestamp(line), *map(int, match.groups())))

    rows = []
    for take in sorted(evidence.glob('take-*')):
        info = load(take / 'take.json')
        cap = load(take / 'capture.json')
        start = cap.get('start_ms', float('inf'))
        stop = cap.get('stop_ms', 0)
        last = cap.get('last_remote_ms')
        helper = take / 'helper.stderr'
        lines = helper.read_text(errors='replace').splitlines() if helper.exists() else []
        starts, attempts = (lines.count(f'replay: graph {s}') for s in ('started', 'attempt'))
        player_path = take / 'player.jsonl'
        player = [json.loads(line) for line in player_path.read_text().splitlines()] if player_path.exists() else []
        in_take = [row for row in player if start <= row['atMs'] <= stop]
        route = len(in_take) >= 10 and all(row['playing'] and any(
            dev['rate'] == 44100 and dev['id'] in row['processOutputs'] and dev['running'] == 1
            for dev in row['outputs']) for row in in_take)
        witness = [at for at, rate, _, audible in speaker_pcm if start <= at <= stop and rate == 44100 and audible > 0]
        # The speaker counter covers the prior second. Ignore possibly overlapping intervals at the tail boundary.
        late = [at for at in witness if at > (last if last is not None else start) + 1000]
        overloads = [at for at in all_overloads.get(cap.get('helper_pid'), []) if cap.get('helper_spawn_ms', 0) <= at <= stop]
        valid = info.get('status') == 0 and cap.get('ended') and cap.get('clean_stop') and starts == attempts == 1 and route and len(witness) >= 3
        if valid and cap.get('tail_ok') and cap.get('self') and cap.get('remote'):
            result = 'pass'
        elif valid and not cap.get('tail_ok') and late:
            result = 'death'
        else:
            result = 'invalid'
        probe = cap.get('probe') or {}
        # Operational definition: both of the host's 1-min load samples were below 75% of logical CPU count.
        low_load = bool(info and max(info['load_before'][0], info['load_after'][0]) < 0.75 * info['cores'])
        rows.append(dict(info, result=result, graph_starts=starts, graph_attempts=attempts, mic_stretches=cap.get('self'),
                         remote_stretches=cap.get('remote'), stop_ok=cap.get('ended'), remote_tail_ms=cap.get('tail_ms'),
                         speaker_windows=len(witness), speaker_windows_after_loss=len(late), overload_count=len(overloads),
                         last_signal_minus_first_overload_ms=last - overloads[0] if last is not None and overloads else None,
                         probe_same_player=probe.get('pid') == cap.get('pid') and bool(probe),
                         probe_recovered=bool(probe.get('remote_samples')), low_load=low_load))
    save(evidence / 'arm-results.json', rows)
    summary = ['Take | Result | Graphs | Mic/remote stretches | Stop ≤10s | Remote tail ms | Witness late | Same-player speech | HAL skips | 1-min load pre/post (CPUs)']
    for d in rows:
        summary.append(f'{d["take"]} | {d["result"]} | {d["graph_starts"]} | {d["mic_stretches"]}/{d["remote_stretches"]} | '
                       f'{d["stop_ok"]} | {d["remote_tail_ms"]} | {d["speaker_windows_after_loss"]} | '
                       f'{d["probe_recovered"]} | {d["overload_count"]} | {d["load_before"][0]}/{d["load_after"][0]} ({d["cores"]})')
    passed = sum(d['result'] == 'pass' for d in rows)
    deaths = sum(d['result'] == 'death' for d in rows)
    summary.append(f'{passed}/{count} strict; {deaths} witnessed tap deaths; {count-passed-deaths} invalid/missing')
    table = '\n'.join(summary)
    (evidence / 'arm-summary.txt').write_text(table + '\n')
    notice('Arm64 recorder takes', table)
    return 0 if passed == count else 1


if '--summarize' in sys.argv:
    sys.exit(summarize())
record()
