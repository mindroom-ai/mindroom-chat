"""Require a live format repair, a qualified pending flush, and both phrases on both sides."""

import json
import sys
from pathlib import Path

folder = Path(sys.argv[1])
capture = json.loads((folder / 'capture.json').read_text())
whisper = json.loads((folder / 'whisper.json').read_text())
lines = (folder / 'helper.stderr').read_text().splitlines()
started = [i for i, line in enumerate(lines) if line == 'replay: graph started']
attempts = lines.count('replay: graph attempt')
closes = [i for i, line in enumerate(lines) if 'close flushing=' in line]
pre = all(whisper.get('before', {}).values()) and len(whisper.get('before', {})) == 2
post = all(whisper.get('after', {}).values()) and len(whisper.get('after', {})) == 2
pending = []
flushed = []
if len(started) == len(closes) == 2 and 'flushing=true' in lines[closes[0]]:
    pending = [lane for marker, lane in [('micPending', 'self'), ('remotePending', 'remote')]
               if f'{marker}=true' in lines[closes[0]]]
    flushed = [lane for lane in pending if any(f'flush {lane} ' in line for line in lines[closes[0]:started[1]])]
target = sys.argv[2] if len(sys.argv) > 2 else '48000'
changed = f'nominal and virtual input rate now {target}.0' in (folder / 'switch.txt').read_text()
result = dict(changed=changed, graph_attempts=attempts, graph_starts=len(started), before=pre, after=post,
              pending=pending, flushed=flushed, ended=capture.get('ended', False), tail_ok=capture.get('tail_ok', False))
result['pass'] = changed and attempts == len(started) == 2 and pre and post and bool(pending) and pending == flushed and result['ended'] and result['tail_ok']
print(json.dumps(result), flush=True)
(folder / 'mic-rate-result.json').write_text(json.dumps(result) + '\n')
print(f'::notice title=Live microphone format change::{result}', flush=True)
sys.exit(not result['pass'])
