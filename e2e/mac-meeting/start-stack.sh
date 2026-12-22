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
uv pip install --python "$work/synapse-venv/bin/python" matrix-synapse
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

nohup whisper-server -m "$work/ggml-small.en.bin" -ng -t 6 --host 127.0.0.1 --port 8178 \
  --inference-path /v1/audio/transcriptions > "$work/whisper-server.log" 2>&1 < /dev/null &
# Confirm the exact multipart endpoint and JSON shape before involving the backend.
if ! curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 60 --retry-max-time 90 \
  -F "file=@$work/Test Meeting.app/Contents/Resources/meeting.wav" -F model=small.en -F language=en \
  http://127.0.0.1:8178/v1/audio/transcriptions > "$work/whisper-probe.json"; then
  tail -15 "$work/whisper-server.log"
  exit 1
fi
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["text"].strip()' "$work/whisper-probe.json"
echo '::notice title=Stage B Whisper::Local OpenAI-compatible multipart transcription returned text'

# stdout includes the disposable account's credentials; never print or upload it.
if ! python3 scripts/agent-stack/stack.py 0 up --checkout "$work/backend" --ref "$backend" --model stub \
  > "$work/stack-result.json" 2> "$work/stack-start.log"; then
  grep '^agent-stack:' "$work/stack-start.log" | tail -12 || true
  exit 1
fi
python3 - "$work/stack-result.json" <<'PY'
import json
import sys
from pathlib import Path
state = json.loads(Path(sys.argv[1]).read_text())
assert state["transcription"] is not None
path = Path(state["dir"]) / "config.yaml"
old = f'    host: {state["stubUrl"]}\n    model: stub-transcribe\n'
config = path.read_text()
assert config.count(old) == 1, "Could not find the generated stand-in STT setting"
path.write_text(config.replace(old, "    host: http://127.0.0.1:8178/v1\n    model: small.en\n    credentials_service: null\n"))
PY
echo "::notice title=Stage B backend::MindRoom $backend running; hot-reload config points only speech to local Whisper"
