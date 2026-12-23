"""Keep native takes at the job's mic rate; verify speech and the strict tail rule."""

import json
import subprocess
import sys
from pathlib import Path

work = Path(sys.argv[1])
evidence = work / 'evidence'
result = []
for take in range(1, 1 + int(sys.argv[2])):
    folder = evidence / f'normal-{take}'
    folder.mkdir(parents=True)
    recorded = subprocess.run([sys.executable, 'e2e/mac-meeting/record.py', str(work), str(folder), 'variant'], timeout=100)
    transcript = subprocess.run([sys.executable, 'e2e/mac-meeting/transcribe.py', str(work / 'ggml-small.en.bin'), str(folder)],
                                timeout=410)
    capture_file = folder / 'capture.json'
    capture = json.loads(capture_file.read_text()) if capture_file.exists() else {}
    helper = folder / 'helper.stderr'
    lines = helper.read_text(errors='replace').splitlines() if helper.exists() else []
    start = lines.count('replay: graph started')
    strict = recorded.returncode == transcript.returncode == 0 and capture.get('tail_ok') and start == lines.count('replay: graph attempt') == 1
    result.append(dict(take=take, started=capture.get('started'), graph_starts=start,
                       full_phrases=transcript.returncode == 0, remote_tail_ms=capture.get('tail_ms'),
                       ended=capture.get('ended'), strict=bool(strict)))
summary = json.dumps(result)
(evidence / 'normal-summary.json').write_text(summary + '\n')
print(f'::notice title=Mono normal takes::{summary}', flush=True)
sys.exit(not all(row['strict'] for row in result))
