#!/bin/bash
set -euo pipefail
umask 077
work="$RUNNER_TEMP/mac-meeting"
export E2E_AGENT_STACK_ROOT="$work/stack"
# Known backend commit with the external transcript and Matrix HTTP contracts.
backend=aa8575c6525899868f085a3bb76f0d475d5c578f
mkdir -p "$work/synapse" "$work/backend"
git -C "$work/backend" init -q
git -C "$work/backend" fetch -q --depth 1 https://github.com/mindroom-ai/mindroom.git "$backend"
git -C "$work/backend" checkout -q --detach FETCH_HEAD

python3 -m pip install uv
uv venv "$work/synapse-venv"
# Newer Synapse releases dropped Intel macOS wheels and compiled three Rust
# packages for ~9 minutes. This last x86 wheel is for the loopback-only test.
# prometheus-client 0.27 changed Collector inheritance; 1.143.0 fails at import.
uv pip install --only-binary=:all: --python "$work/synapse-venv/bin/python" \
  matrix-synapse==1.143.0 prometheus-client==0.23.1
cat > "$work/synapse/homeserver.yaml" <<EOF_CONFIG
server_name: matrix.localhost
pid_file: "$work/synapse/homeserver.pid"
public_baseurl: http://127.0.0.1:28008/
listeners:
  - port: 28008
    bind_addresses: ['127.0.0.1']
    type: http
    resources:
      - names: [client, federation]
database:
  name: sqlite3
  args:
    database: "$work/synapse/homeserver.db"
media_store_path: "$work/synapse/media"
signing_key_path: "$work/synapse/homeserver.signing.key"
enable_registration: true
enable_registration_without_verification: true
report_stats: false
suppress_key_server_warning: true
rc_registration: {per_second: 100, burst_count: 100}
rc_message: {per_second: 100, burst_count: 100}
EOF_CONFIG
nohup "$work/synapse-venv/bin/python" -m synapse.app.homeserver --config-path "$work/synapse/homeserver.yaml" \
  > "$work/synapse.log" 2>&1 < /dev/null &
if ! curl -fsS --retry 30 --retry-connrefused --retry-delay 1 --max-time 2 --retry-max-time 35 \
  http://127.0.0.1:28008/_matrix/client/versions > /dev/null; then
  tail -15 "$work/synapse.log"
  exit 1
fi
echo '::notice title=Stage B Synapse::Client versions endpoint reachable'

# The upstream Whisper endpoint accepted a connection but never returned in
# the hosted smoke test. Use the same real CLI that passed Stage A instead.
nohup python3 e2e/mac-meeting/whisper-http.py "$work/ggml-base.en.bin" \
  > "$work/evidence/whisper-http.log" 2>&1 < /dev/null &
afconvert -f WAVE -d LEI16@16000 -c 1 "$work/Test Meeting.app/Contents/Resources/meeting.wav" "$work/whisper-probe.wav"
# Confirm the exact multipart endpoint and JSON shape before involving the backend.
if ! elapsed=$(curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 30 --retry-max-time 45 \
  -F "file=@$work/whisper-probe.wav" -F model=base.en -F language=en \
  http://127.0.0.1:8178/v1/audio/transcriptions --output "$work/whisper-probe.json" --write-out '%{time_total}'); then
  tail -15 "$work/evidence/whisper-http.log"
  exit 1
fi
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["text"].strip()' "$work/whisper-probe.json"
echo "::notice title=Stage B Whisper::Local OpenAI-compatible multipart transcription returned text in ${elapsed}s"

# stdout includes the disposable account's credentials and is not guaranteed pure JSON.
# Discard it and read the private state file stack.py writes after readiness.
if ! python3 scripts/agent-stack/stack.py 0 up --checkout "$work/backend" --ref "$backend" --model stub \
  > /dev/null 2> >(tee "$work/stack-start.log" | grep -E '^agent-stack: (copying MindRoom|installing its environment|ready:)'); then
  grep '^agent-stack:' "$work/stack-start.log" | tail -12 || true
  exit 1
fi
python3 - "$E2E_AGENT_STACK_ROOT/slot-0/state.json" <<'PY'
import json
import sys
from pathlib import Path
state = json.loads(Path(sys.argv[1]).read_text())
assert state["ready"] and state["transcription"] is not None
path = Path(state["dir"]) / "config.yaml"
old = f'    host: {state["stubUrl"]}\n    model: stub-transcribe\n'
config = path.read_text()
assert config.count(old) == 1, "Could not find the generated stand-in STT setting"
path.write_text(config.replace(old, "    host: http://127.0.0.1:8178/v1\n    model: base.en\n    credentials_service: null\n"))
PY
echo "::notice title=Stage B backend::MindRoom $backend running; hot-reload config points only speech to local Whisper"
