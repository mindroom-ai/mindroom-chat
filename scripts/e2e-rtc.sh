#!/usr/bin/env bash
# Start or stop a LiveKit server and a MatrixRTC authorization service for one end-to-end slot,
# so the call specs can place real calls.
#
# Usage: scripts/e2e-rtc.sh <slot 0-99> up|down|env|preflight
#   up    start missing components and wait for both services to be healthy
#   down  stop both
#   preflight  refuse an existing LiveKit container or authorization process
#   env   print the variables the slot's homeserver and specs read
#
# Run the specs with the printed variables, after restarting the slot's homeserver so it
# announces the service (`org.matrix.msc4143.rtc_foci`):
#   eval "$(scripts/e2e-rtc.sh 21 env)"; scripts/e2e-slot.sh 21 down; scripts/e2e-rtc.sh 21 up
#   scripts/e2e-slot.sh 21 npx playwright test e2e/calls/calls.spec.ts
#
# Ports for slot N: LiveKit signalling 29200+N, its WebRTC TCP 29300+N and UDP 29400+N, the
# authorization service 29500+N. Media stays on 127.0.0.1.
set -euo pipefail
slot="${1:?slot number}"
action="${2:?up, down, env or preflight}"
owner="${3:-}"  # Internal create/down pairs use the slot runner's unique claim name.
helpers="$(cd "$(dirname "$0")" && pwd)"
cd "${E2E_CHECKOUT:-$helpers/..}"
. "$helpers/private-dir.sh"

livekit_port=$((29200 + slot))
tcp_port=$((29300 + slot))
udp_port=$((29400 + slot))
auth_port=$((29500 + slot))
matrix_port=$([ "$slot" = 0 ] && echo 28008 || echo $((28100 + slot)))
container="mindroom-client-e2e-rtc-$slot-livekit"
# Not under $TMPDIR, which `nix develop` sets per shell: `down` must find what any shell started.
state="/tmp/mindroom-client-e2e-rtc-$slot"
key=devkey
secret=mindroom-client-e2e-livekit-secret-0123456789

fail() { echo "e2e-rtc $slot: $*" >&2; exit 1; }
require_claim() {
  [ -n "$owner" ] || return 0  # Standalone operator actions have no owner argument.
  local claim="${E2E_SLOT_CLAIM:-}"
  if [[ "${claim##*/}" != "$owner" ]] || ! python3 -B "$helpers/e2e_slot_claim.py" "$slot" "$claim"; then
    echo "e2e-rtc $slot: lost the slot claim ($claim)" >&2
    exit 2
  fi
}
owner_label="mindroom-client-e2e.rtc-owner=$owner"
livekit_id() {
  # Managed cleanup must not wait indefinitely on the same daemon that stalled startup.
  python3 -B -c 'import subprocess, sys
try:
    result = subprocess.run(sys.argv[1:], stdout=subprocess.PIPE, timeout=10)
except subprocess.TimeoutExpired:
    sys.exit("e2e-rtc: timed out inspecting LiveKit")
sys.stdout.buffer.write(result.stdout)
sys.exit(result.returncode)' docker ps --all --quiet --filter "name=^/$container\$" "$@"
}

authorization() {
  if [[ -e "$state" || -L "$state" ]]; then private_dir "$state"; fi
  PYTHONPATH="$helpers/agent-stack" python3 -B - "$state" "$auth_port" "$1" "$2" "$slot" <<'PY'
import errno
import socket
import sys
import time
from pathlib import Path

from stack import StackError, process_matches, require_slot_claim, stop_process

state, port, action, owner, slot = sys.argv[1:]
pid_file = Path(state) / "auth.pid"
marker = f"--e2e-rtc-auth={state}"
deadline = None
try:
    if pid_file.is_symlink() or (pid_file.exists() and not pid_file.is_file()):
        raise StackError(f"refusing unknown PID file {pid_file}")
    if pid_file.is_file():
        pid = int(pid_file.read_text().strip())
        stdout = None
        owned = process_matches(pid, marker)
        if owned is False:
            marker, stdout = "e2e/rtc/authorization-service.mjs", Path(state) / "auth.log"
            owned = process_matches(pid, marker, stdout=stdout)
        if owner and owned:
            marker = f"--e2e-rtc-auth={state}/{owner}"
            owned = True if process_matches(pid, marker) is True else None
        if owned is None:
            raise StackError(f"cannot verify RTC authorization PID {pid}; inspect and stop it before retrying")
        if owned:
            if action != "down":
                print(pid)
                sys.exit(0)
            if owner:
                require_slot_claim(int(slot))
            stop_process(pid, marker, group=False, stdout=stdout)
            deadline = time.monotonic() + 2
    while True:
        remaining = 0.5 if deadline is None else deadline - time.monotonic()
        if remaining <= 0:
            break
        with socket.socket() as probe:
            probe.settimeout(min(0.5, remaining))
            if probe.connect_ex(("127.0.0.1", int(port))) == errno.ECONNREFUSED:
                sys.exit(0)
        if deadline is None or (remaining := deadline - time.monotonic()) <= 0:
            break
        time.sleep(min(0.05, remaining))
    raise StackError(f"RTC authorization port {port} is not confirmed free")
except (StackError, OSError, ValueError) as error:
    sys.exit(f"e2e-rtc: {error}")
PY
}

case "$action" in
  env)
    echo "export E2E_LIVEKIT_SERVICE_URL=http://127.0.0.1:$auth_port"
    echo "export E2E_LIVEKIT_URL=ws://127.0.0.1:$livekit_port"
    ;;
  preflight | up | create)
    [[ "$action" != create || -n "$owner" ]] || fail 'create needs a slot claim'
    id=$(livekit_id) || { echo "e2e-rtc $slot: cannot inspect LiveKit container $container" >&2; exit 2; }
    pid=$(authorization probe '') || exit 2
    if [[ "$action" != up && -n "$id$pid" ]]; then
      echo "e2e-rtc $slot: RTC service already exists; stop it or pick another slot" >&2
      exit 2
    fi
    [ "$action" != preflight ] || exit 0
    if [ -z "$id" ]; then
      require_claim
      docker run -d --rm --name "$container" ${owner:+--label "$owner_label"} --network host livekit/livekit-server:latest \
        --bind 127.0.0.1 --port "$livekit_port" --node-ip 127.0.0.1 \
        --rtc.tcp_port "$tcp_port" --rtc.udp_port.start "$udp_port" --rtc.udp_port.end "$udp_port" \
        --keys "$key: $secret" >/dev/null || fail "could not start LiveKit container $container"
    fi
    if [ -z "$pid" ]; then
      # Do not adopt an authorization process that appeared while Docker was starting.
      pid=$(authorization probe '') || exit 1
      [ -z "$pid" ] || fail 'authorization started concurrently'
      require_claim
      private_dir "$state"
      # Publish ownership before spawn; an empty PID is intentionally not proof of absence.
      printf '%s\n' "$owner" >"$state/auth.owner"
      : >"$state/auth.pid"
      RTC_AUTH_PORT="$auth_port" RTC_HOMESERVER_URL="http://127.0.0.1:$matrix_port" \
        RTC_LIVEKIT_URL="ws://127.0.0.1:$livekit_port" RTC_LIVEKIT_KEY="$key" \
        RTC_LIVEKIT_SECRET="$secret" \
        nohup bash -c 'echo "$$" >"$1/auth.pid" && exec node e2e/rtc/authorization-service.mjs "$2"' \
          rtc-auth "$state" "--e2e-rtc-auth=$state${owner:+/$owner}" >"$state/auth.log" 2>&1 &
    fi
    for ((i = 0; i < 60; ++i)); do
      if curl -fsS -o /dev/null "http://127.0.0.1:$livekit_port" 2>/dev/null &&
        curl -fsS -o /dev/null "http://127.0.0.1:$auth_port/healthz" 2>/dev/null; then
        echo "e2e-rtc $slot: LiveKit ws://127.0.0.1:$livekit_port, authorization http://127.0.0.1:$auth_port" >&2
        exit 0
      fi
      sleep 0.5
    done
    echo "e2e-rtc $slot: LiveKit or the authorization service did not start (log: $state/auth.log)" >&2
    exit 1
    ;;
  down)
    failed=0
    record_failure() { echo "e2e-rtc $slot: $*" >&2; failed=1; }
    id=$(livekit_id ${owner:+--filter "label=$owner_label"}) || record_failure "cannot inspect LiveKit container $container"
    require_claim
    if [[ "$failed" = 0 && -n "$id" ]] && ! docker rm -f "$id" >/dev/null; then
      if ! id=$(livekit_id ${owner:+--filter "label=$owner_label"}); then
        record_failure "cannot confirm that LiveKit stopped ($container)"
      elif [ -n "$id" ]; then
        record_failure "could not stop LiveKit container $container"
      fi
    fi
    require_claim
    if [ -n "$owner" ]; then
      [[ -d "$state" || -L "$state" ]] || exit "$failed"
      private_dir "$state"
      [[ ! -L "$state/auth.owner" && -f "$state/auth.owner" && $(cat "$state/auth.owner") = "$owner" ]] || exit "$failed"
    fi
    require_claim
    authorization down "$owner"
    require_claim
    [ "$failed" = 0 ] || exit "$failed"
    rm -rf "$state"
    ;;
  *)
    echo "e2e-rtc: unknown action $action" >&2
    exit 2
    ;;
esac
