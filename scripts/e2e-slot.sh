#!/usr/bin/env bash
# Run a command against an isolated end-to-end environment, so several runs can share a machine.
#
# Usage: scripts/e2e-slot.sh <slot 0-99> [--snapshot[=<rev>]] [--preview] [--fresh] [--rtc] <command...>
#   scripts/e2e-slot.sh 3 just e2e e2e/account/password-login.spec.ts
#   scripts/e2e-slot.sh 3 --preview npx playwright test e2e/threads/pinned-threads.live.spec.ts
#   scripts/e2e-slot.sh 3 --rtc --preview npx playwright test e2e/calls/calls.spec.ts
#   scripts/e2e-slot.sh build [<rev>] # cache the commit's preview and fixture pages without using a slot
#   scripts/e2e-slot.sh 3 preflight  # check that a fresh run can use this slot, without claiming it
#   scripts/e2e-slot.sh 3 down        # stop that slot's homeserver, agent stack and call service, delete its data
#   scripts/e2e-slot.sh 3 up          # start that slot's homeserver empty and leave it running (for a live deployment)
#
# Slot N gets its own disposable Tuwunel (compose project mindroom-client-e2e-N on port 28100+N)
# and its own Vite dev server port (4300+N). Slot 0 is the default `just hs-up` setup (28008, 4200).
#
# Options, between the slot and the command:
#   --snapshot[=<rev>]  Run the command in a clean copy of a commit (default HEAD) instead of the
#                       shared checkout, so edits other sessions have not committed never reach the
#                       server or the specs. The copy lives in $E2E_SNAPSHOT_ROOT/slot-<N> (default
#                       /tmp/mindroom-client-e2e) until the slot's next snapshot run, and links the
#                       checkout's node_modules. Paths relative to the repository root work as usual.
#                       Implies --fresh.
#   --preview           Serve a production build (`vite build`, then `vite preview`) instead of the
#                       dev server; implies --snapshot. The build also holds the spec fixture pages
#                       (e2e/fixtures/*.html) and is shared by every slot that tests the same commit;
#                       with E2E_PLUGIN_DIRS, it also holds their fixture pages, and with
#                       MINDROOM_CLIENT_PLUGINS those plugins, and is the run's own. The snapshot
#                       gets copies of the directories of both in e2e-plugins/, each once, and both
#                       variables name the copies, so edits in the directories never reach the run;
#                       a copy's link to the app (.mindroom-chat) is a link to the snapshot, and its
#                       links that lead out of the directory (a local package) lead where they did.
#                       Specs that import /src/ modules need the dev server.
#   --fresh             Start the slot's homeserver empty and delete it when the command ends.
#   --rtc               Start the slot's call service (scripts/e2e-rtc.sh: LiveKit and a MatrixRTC
#                       authorization service, the snapshot's own with --snapshot) before the
#                       homeserver, which then announces it, and stop it when the command ends. The
#                       call specs skip without it. Without --fresh, a homeserver the slot already
#                       runs is recreated with the setting and again without it at the end; its
#                       data stays.
#
# At most E2E_MAX_CONCURRENT runs (default 6; 0 turns the cap off) go at once on this machine, over
# all slots and sessions: a run first takes one of that many lock files in
# $E2E_SNAPSHOT_ROOT/tokens (each names its holder), and waits, saying so once, while all are taken.
# Its exit releases it, also on failure or Ctrl-C. `down` and `up` take none.
#
# /tmp/mindroom-slots/<N>.live.json is the contract with a live deployment (the dev repo's
# `scripts/live.py`, mindroom-ai/dev): the wrapper creates it to claim slot N, starts the slot's
# homeserver with `up`, and deletes the file once `down` has stopped every part. A command run
# links an empty file there so live.py cannot acquire the slot either. Unconfirmed cleanup leaves
# the claim in place and fails the run. See docs/perf-and-testing.md for recovery.
# E2E_LIVE_SLOTS_DIR overrides the directory for isolated tests, independently of E2E_SNAPSHOT_ROOT.
set -euo pipefail
# Everything runs from main, which bash reads whole before it starts: editing this file while a
# run is in progress (a shared checkout) cannot change what that run executes next. The scripts it
# sources (scripts/private-dir.sh) or runs are read when the run reaches them.
main() {
  slot="${1:?slot number}"
  shift
  helpers="$(cd "$(dirname "$0")" && pwd)"
  cd "${E2E_CHECKOUT:-$helpers/..}"
  unset E2E_CHECKOUT
  repo="$PWD"
  trap interrupt_slot INT TERM
  if [ "$slot" = build ]; then
    setup_snapshots
    unset E2E_PLUGIN_DIRS MINDROOM_CLIENT_PLUGINS
    tree="$(mktemp -d "$snapshots/build-source.XXXXXXXX")"
    trap 'rm -rf "$tree"' EXIT
    snapshot "${1:-HEAD}" 1
    exit
  fi
  [[ "$slot" =~ ^[0-9]{1,2}$ ]] || fail "invalid slot"
  slot=$((10#$slot))
  if [ "$slot" = 0 ]; then
    export E2E_MATRIX_PORT=28008 E2E_APP_PORT=4200 COMPOSE_PROJECT_NAME=mindroom-client-e2e
  else
    export E2E_MATRIX_PORT=$((28100 + slot)) E2E_APP_PORT=$((4300 + slot)) COMPOSE_PROJECT_NAME="mindroom-client-e2e-$slot"
  fi

  snapshot_rev=
  preview=0
  fresh=0
  rtc=0
  cleanup_matrix=0
  cleanup_rtc=0
  vite_permit=
  while [ $# -gt 0 ]; do
    case "$1" in
      --snapshot) snapshot_rev=HEAD ;;
      --snapshot=*) snapshot_rev="${1#--snapshot=}" ;;
      --preview) preview=1 ;;
      --fresh) fresh=1 ;;
      --rtc) rtc=1 ;;
      --*) fail "unknown option $1" ;;
      *) break ;;
    esac
    shift
  done
  [ $# -gt 0 ] || fail "no command given"
  if [ "$preview" = 1 ] && [ -z "$snapshot_rev" ]; then snapshot_rev=HEAD; fi
  if [ -n "$snapshot_rev" ]; then fresh=1; fi

  live_dir="${E2E_LIVE_SLOTS_DIR:-/tmp/mindroom-slots}"
  [[ "$live_dir" = /* ]] || live_dir="$repo/$live_dir"
  live="$live_dir/$slot.live.json"
  agent_root="${E2E_AGENT_STACK_ROOT:-}"
  [[ -z "$agent_root" || "$agent_root" = /* ]] || agent_root="$repo/$agent_root"
  export E2E_AGENT_STACK_ROOT="$agent_root"
  rtc_service() { E2E_CHECKOUT="$PWD" bash "$helpers/e2e-rtc.sh" "$slot" "$@"; }
  compose_file="$repo/e2e/docker-compose.yaml"
  compose() { docker compose -f "$compose_file" "$@"; }

  unset E2E_SLOT_CLAIM E2E_SLOT_AGENT_STACK
  unset E2E_SLOT_DEV_SERVER_COMMAND E2E_SLOT_VITE_COMMAND
  local app_port="${E2E_PORT-$E2E_APP_PORT}" listener=reuse
  case "$1" in
    preflight)
      refuse_reserved
      check_ports "$app_port" new "$E2E_APP_PORT" "$E2E_MATRIX_PORT"
      exit
      ;;
    down)
      stop_slot operator
      exit
      ;;
  esac
  # The external live.py uses this conditional to detect support for operator up.
  if [ "$1" = up ]; then
    compose --progress quiet down --volumes --remove-orphans
    compose --progress quiet up -d --wait
    exit
  fi

  if [[ -n "$snapshot_rev" || "${E2E_REUSE_EXISTING_SERVER:-}" = 0 ]]; then
    listener=new
  fi
  refuse_reserved
  setup_snapshots
  take_run_token "$@"
  private_dir "$live_dir"
  trap cleanup_slot EXIT
  claim="$(mktemp "$live_dir/.e2e-$slot.XXXXXXXX")"
  # Link to the exact path live.py claims with O_EXCL; its deployment listing skips empty files.
  if ! python3 -c 'import os, sys; os.link(*sys.argv[1:])' "$claim" "$live"; then
    unlink "$claim"
    claim=
    fail "cannot claim $live"
  fi
  export E2E_SLOT_CLAIM="$claim" E2E_SLOT_AGENT_STACK="$helpers/agent-stack/stack.py"
  if [ "$fresh" = 1 ] && { [ -n "$snapshot_rev" ] || [ "$rtc" = 1 ]; }; then
    fresh_preflight
  elif [[ "$fresh" = 0 && "$listener" = new ]]; then
    check_ports "$app_port" "$listener"
  fi

  if [ -n "$snapshot_rev" ]; then
    tree="$snapshots/slot-$slot"
    snapshot "$snapshot_rev" "$preview"
    export E2E_REUSE_EXISTING_SERVER=0
    cd "$tree"
    compose_file="$tree/e2e/docker-compose.yaml"
  fi

  # The imported scripts start their homeserver from E2E_MATRIX_COMPOSE_FILE (scripts/e2e-matrix-up.sh,
  # which scripts/appstore-fixture-up.sh calls); point them at this slot's server.
  export E2E_MATRIX_COMPOSE_FILE="${E2E_MATRIX_COMPOSE_FILE:-$compose_file}"
  # Use current lifecycle helpers around the snapshot's authorization service.
  if [ "$rtc" = 1 ]; then
    rtc_vars="$(rtc_service env)"
    eval "$rtc_vars"
    require_slot
    run_child rtc_service preflight
    require_slot
    cleanup_rtc=1
    run_child rtc_service create "${claim##*/}"
  fi
  if [ "$fresh" = 1 ]; then
    fresh_preflight
    cleanup_matrix=1
    run_child compose --progress quiet down --volumes --remove-orphans
  fi
  # With --rtc, `up` also recreates a running homeserver that does not announce the call service yet.
  if [ "$fresh" = 1 ] || [ "$rtc" = 1 ] ||
    ! run_child curl -fsS -o /dev/null "http://127.0.0.1:$E2E_MATRIX_PORT/_matrix/client/versions" 2>/dev/null; then
    require_slot
    [ "$rtc" = 0 ] || cleanup_matrix=1
    run_child compose --progress quiet up -d --wait
  fi
  # Dev servers started for this slot do not watch files (see vite.config.js); set E2E_NO_WATCH=0 to watch.
  export E2E_NO_WATCH="${E2E_NO_WATCH:-1}"
  export CHROMIUM_PATH="${CHROMIUM_PATH:-$(command -v chromium || true)}"
  export PLAYWRIGHT_CHROMIUM_EXECUTABLE="${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-$CHROMIUM_PATH}"
  require_slot
  if [[ "$preview" = 1 || -z "${E2E_SERVER_COMMAND+x}" ]]; then
    # Expand the port in Playwright's webServer shell, after the child can set E2E_PORT.
    local launcher args='--port "${E2E_PORT-${E2E_APP_PORT}}" --strictPort'
    if [[ "$preview" = 1 ]]; then
      # Playwright and archived specs read the build path from the snapshot, next to builds/.
      args="preview --host 127.0.0.1 $args --outDir ../builds/${build##*/}"
    fi
    vite_permit="$snapshots/${claim##*/}.vite"
    : >"$vite_permit"
    export E2E_SLOT_VITE_HELPER="$helpers/e2e-vite.py" E2E_SLOT_VITE_PERMIT="$vite_permit"
    # webServer runs /bin/sh; paths travel in the environment, not in Bash-quoted source.
    launcher='python3 -B "$E2E_SLOT_VITE_HELPER" run '"$slot"' "$E2E_SLOT_CLAIM" "$E2E_SLOT_VITE_PERMIT" vite '
    export E2E_SERVER_COMMAND="$launcher$args"
    if [[ "$preview" = 0 ]]; then
      export E2E_SLOT_DEV_SERVER_COMMAND="$E2E_SERVER_COMMAND" E2E_SLOT_VITE_COMMAND="$launcher"
    fi
  fi
  # Keep foreground input and terminal Ctrl-C without putting the command in a separate job.
  if [[ -t 0 || -t 1 || -t 2 ]]; then without_token "$@"; else run_child "$@"; fi
}

setup_snapshots() {
  # Not under $TMPDIR: nix develop gives each shell its own.
  snapshots="${E2E_SNAPSHOT_ROOT:-/tmp/mindroom-client-e2e}"
  [[ "$snapshots" = /* ]] || snapshots="$repo/$snapshots"
  . "$helpers/private-dir.sh"
  private_dir "$snapshots"
}

snapshot() {
  sha="$(git rev-parse --verify --quiet "$1^{commit}")" || fail "$1 is not a commit"
  if [ "$slot" != build ]; then require_slot; rm -rf "$tree"; fi
  mkdir -p "$tree"
  git archive "$sha" | tar -x -C "$tree"
  ln -s "$repo/node_modules" "$tree/node_modules"
  if [[ "$slot" != build ]]; then guard_agent_fixture; fi
  # The copy has no .git, so give the build the version the checkout would report.
  export MINDROOM_BUILD_VERSION="$sha"
  [ "$2" = 1 ] || return 0
  build="$snapshots/builds/$sha"
  if [ -n "${E2E_PLUGIN_DIRS:-}${MINDROOM_CLIENT_PLUGINS:-}" ]; then
    # Plugins are not pinned by the commit, so build from private copies each run.
    build="$snapshots/builds/slot-$slot"
    mkdir -p "$tree/e2e-plugins"
    declare -A plugin_copies=()
    copy_plugin_dirs E2E_PLUGIN_DIRS :
    copy_plugin_dirs MINDROOM_CLIENT_PLUGINS ,
  fi
  run_child build_preview
}

guard_agent_fixture() {
  local stack=scripts/agent-stack/stack.py spec=e2e/perf/real-work.live.spec.ts helper=e2e/helpers/agentStack.ts
  if [[ ! -e "$tree/$helper" && ! -L "$tree/$helper" && ! -e "$tree/$spec" && ! -L "$tree/$spec" ]]; then return; fi
  require_slot
  (
    [[ ! -L "$tree" ]] && cd "$tree" && [[ ! . -ef "$repo" ]] || exit 2
    for path in scripts scripts/agent-stack "$stack" scripts/agent-stack/stub_model.py e2e e2e/perf "$spec" e2e/helpers "$helper"; do
      [[ ! -L "$path" ]] || exit 2
    done
    [[ -f "$stack" && -f "$helper" && -f scripts/agent-stack/stub_model.py ]] || exit 2
    # Only older helpers need the environment override; never rewrite the archived Python module.
    require_slot
    python3 - "$helper" <<'PY' || exit 2
from pathlib import Path
import re
import sys
helper = Path(sys.argv[1])
entry = (rb"(?m)^(?:export )?const STACK_SCRIPT\s*=\s*(?P<override>process\.env\.E2E_SLOT_AGENT_STACK\s*\?\?\s*)?"
         rb"(?=fileURLToPath\(\s*new URL\(\s*['\"]\.\./\.\./scripts/agent-stack/stack\.py['\"],\s*import\.meta\.url\s*\)\s*\))")
source = helper.read_bytes()
matches = list(re.finditer(entry, source))
if len(matches) != 1:
    sys.exit(2)
match, = matches
if match["override"]:
    sys.exit(0)
pos = match.end()
helper.unlink()
with helper.open("xb") as output:
    output.write(source[:pos] + b"process.env.E2E_SLOT_AGENT_STACK ?? " + source[pos:])
PY
  ) || fail "incompatible agent fixture in $sha; use a revision with the standard agentStack helper"
  export E2E_AGENT_STACK_CHECKOUT="$tree"
}

build_preview() {
  mkdir -p "$snapshots/builds"
  (
    # One build per commit (per run with plugin directories); slots that start together wait for the first one.
    flock 9
    if [[ "$build" = "$snapshots/builds/slot-$slot" || ! -e "$build/.complete" ]]; then
      if [ "$slot" != build ]; then require_slot; fi
      echo "e2e-slot: building ${sha:0:12} into $build" >&2
      partial="$build.partial"
      rm -rf "$partial"
      cd "$tree"
      if ! {
        npx vite build --outDir "$partial" --emptyOutDir &&
          E2E_FIXTURE_PAGES=1 npx vite build --outDir "$partial"
      } >"$build.log" 2>&1; then
        tail -n 30 "$build.log" >&2
        echo "e2e-slot: the build failed; its log is $build.log" >&2
        exit 1
      fi
      touch "$partial/.complete"
      if [ "$slot" != build ]; then require_slot; fi
      rm -rf "$build"
      mv "$partial" "$build"
    fi
    touch "$build"
    # Builds nobody used for a day go.
    find "$snapshots/builds" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -exec rm -rf {} +
  ) 9>"$build.lock"
}

fail() { echo "e2e-slot $slot: $*" >&2; exit 2; }

refuse_reserved() {
  if [[ -e "$live" || -L "$live" ]]; then fail "a live deployment or E2E run claims the slot ($live)"; fi
}

check_ports() {
  python3 - "$slot" "$@" <<'PYTHON'
import errno
import os
import socket
import sys

slot, value, listener, *canonical = sys.argv[1:]
digits = value.lstrip("0")
if not (digits.isascii() and digits.isdecimal() and len(digits) <= 5 and int(digits) <= 65535):
    print(f"e2e-slot: invalid TCP port {value!r} for slot {slot}", file=sys.stderr)
    sys.exit(2)
app_port = int(digits)
if app_port == int(os.environ["E2E_MATRIX_PORT"]):
    print(f"e2e-slot: app port {app_port} matches the Matrix port for slot {slot}", file=sys.stderr)
    sys.exit(2)
ports = list(map(int, canonical))
if listener == "new":
    ports.append(app_port)
for port in dict.fromkeys(ports):
    with socket.socket() as probe:
        probe.settimeout(0.2)
        if probe.connect_ex(("127.0.0.1", port)) != errno.ECONNREFUSED:
            print(f"e2e-slot: port {port} of slot {slot} is busy or unknown; stop it or pick another slot",
                  file=sys.stderr)
            sys.exit(2)
PYTHON
}

check_fresh_services() {
  local states
  check_ports "$app_port" "$listener" "$E2E_APP_PORT" "$E2E_MATRIX_PORT"
  states=$(docker ps --all --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" --format 'state={{.State}}') ||
    fail "cannot inspect Compose project $COMPOSE_PROJECT_NAME"
  [[ -z "$states" || "$states" =~ ^state=exited($'\n'state=exited)*$ ]] ||
    fail "Compose project $COMPOSE_PROJECT_NAME is active or unknown; stop it or pick another slot"
  python3 "$helpers/agent-stack/stack.py" "$slot" preflight
}

fresh_preflight() {
  require_slot
  run_child check_fresh_services
  require_slot
}

owns_slot() { python3 -B "$helpers/e2e_slot_claim.py" "$slot" "${claim:-}"; }

require_slot() { owns_slot || fail "lost the slot claim ($live)"; }

stop_slot() {
  local mode=$1 failed=0
  local -a matrix=("E2E_MATRIX_PORT=$E2E_MATRIX_PORT" "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME"
    docker compose -f "$compose_file")
  step() {
    if [[ "$mode" = recovery ]]; then
      printf '  '; printf '%q ' "$@"; printf '\n'
    elif [[ "$mode" = operator ]] || owns_slot; then
      without_token "$@" || failed=1
    else
      failed=1
    fi
  }
  if [ -n "$vite_permit" ]; then step python3 -B "$helpers/e2e-vite.py" stop "$slot" "$claim" "$vite_permit"; fi
  # A refused or interrupted create must not stop RTC outside this claim.
  if [[ "$cleanup_rtc" = 1 ]]; then
    step env "E2E_CHECKOUT=$PWD" "E2E_SLOT_CLAIM=$claim" bash "$helpers/e2e-rtc.sh" "$slot" down "${claim##*/}"
  fi
  if [[ "$mode" = operator || "$cleanup_matrix" = 1 ]]; then
    if [[ "$mode" != operator && "$fresh" = 0 ]]; then
      # The homeserver outlives the run: it stops naming the call service that is gone.
      step env E2E_LIVEKIT_SERVICE_URL= "${matrix[@]}" --progress quiet up -d --wait
    else
      step env "${matrix[@]}" down --volumes --remove-orphans
      step env "E2E_SLOT_CLAIM=${claim:-}" "E2E_AGENT_STACK_ROOT=$agent_root" \
        python3 "$helpers/agent-stack/stack.py" "$slot" down
    fi
  fi
  if [[ "$mode" = operator ]]; then step rtc_service down; fi
  [ "$failed" = 0 ]
}

cleanup_slot() {
  local status=$?
  trap '' INT TERM
  [ -n "${claim:-}" ] || return "$status"
  if owns_slot && stop_slot owned && owns_slot && unlink "$live"; then
    unlink "$claim"
    return "$status"
  fi
  if owns_slot; then
    echo "e2e-slot $slot: teardown failed; slot is still reserved ($live); agent root: ${agent_root:-stack.py default}" >&2
    echo 'Wait for the old runner and its commands to exit; verify ownership of any surviving services. Keep the claim in place during recovery.' >&2
    printf 'Before each command, confirm %q and %q are still non-symlinks to the same inode.\n' "$live" "$claim" >&2
    stop_slot recovery >&2
    printf 'Only after confirming cleanup, and only if these are still the same inode, unlink %q and %q.\n' "$live" "$claim" >&2
  else
    if [ -n "$vite_permit" ]; then rm -f -- "$vite_permit"; fi
    unlink "$claim"
    echo "e2e-slot $slot: lost the slot claim ($live); leaving its replacement untouched; agent root: ${agent_root:-stack.py default}" >&2
  fi
  [ "$status" != 0 ] || status=1
  exit "$status"
}

# Give only this child tree its own process group, using Bash job control on Linux and macOS.
run_child() {
  set -m
  # Keep the wrapper alive until the foreground child has handled SIGINT.
  (set +m; trap : INT TERM; without_token "$@") &
  set +m
  wait "$!"
}

interrupt_slot() {
  trap '' INT TERM
  local pid sig i
  pid=$(jobs -p) # Only one headless job is active at a time.
  if [ -n "$pid" ]; then
    # Give Playwright time to stop its detached web server; inherited ignored INT is possible.
    for sig in INT TERM KILL; do
      kill "-$sig" -- "-$pid" 2>/dev/null || break
      [ "$sig" != KILL ] || break
      for ((i = 0; i < 20; i++)); do
        kill -0 -- "-$pid" 2>/dev/null || break 2
        sleep 0.1
      done
    done
    wait "$pid" || true
  fi
  exit 130
}

# Copies the directories that the variable named $1 lists, split on $2 only (so a name such as
# plugin[1] stays itself), trimmed and relative to the snapshot $tree, into its e2e-plugins/, named as
# they are, and points the variable at the copies. A directory that plugin_copies already maps to its
# copy is not copied again. A name another copy has refuses the run for E2E_PLUGIN_DIRS, whose names
# the fixture page URLs and Playwright projects take, and gets a number for MINDROOM_CLIENT_PLUGINS.
copy_plugin_dirs() {
  local dir real copy name n parts link target copies=
  [ -n "${!1:-}" ] || return 0
  mapfile -t -d "$2" parts < <(printf '%s' "${!1}")
  for dir in "${parts[@]}"; do
    dir="${dir#"${dir%%[![:space:]]*}"}"
    dir="${dir%"${dir##*[![:space:]]}"}"
    [ -n "$dir" ] || continue
    real="$(cd "$tree" && cd "$dir" && pwd -P)"
    copy="${plugin_copies[$real]:-}"
    if [ -z "$copy" ]; then
      name="$(basename "$real")"
      copy="$tree/e2e-plugins/$name"
      n=1
      while [ -e "$copy" ]; do
        if [ "$1" = E2E_PLUGIN_DIRS ]; then
          echo "e2e-slot: two directories of E2E_PLUGIN_DIRS are named $name" >&2
          exit 2
        fi
        n=$((n + 1))
        copy="$tree/e2e-plugins/$name-$n"
      done
      plugin_copies[$real]="$copy"
      mkdir "$copy"
      # Its link to the app, a link or a submodule (docs/development.md), stays out: the copy's is
      # the snapshot.
      tar -C "$real" --exclude=./.mindroom-chat -cf - . | tar -C "$copy" -xf -
      # A link that leads out of the directory, as npm makes one for a local package, leads where it
      # did, and an absolute one into the directory leads into the copy.
      find "$copy" -type l -print0 | while IFS= read -r -d '' link; do
        target="$(readlink -f "$real/${link#"$copy"/}" || true)"
        case "$target" in
          "") ;;
          "$real" | "$real"/*)
            if [[ "$(readlink "$link")" == /* ]]; then ln -sfn "$copy${target#"$real"}" "$link"; fi
            ;;
          *) ln -sfn "$target" "$link" ;;
        esac
      done
      if [ -e "$real/.mindroom-chat" ]; then ln -s "$tree" "$copy/.mindroom-chat"; fi
    fi
    copies="${copies:+$copies$2}$copy"
  done
  export "$1=$copies"
}

# Runs a command without the run token's descriptor: only this script holds it, so a server the
# command leaves running in the background (the call service's authorization service, a server a
# spec starts) cannot keep the token after the run.
without_token() {
  if [ -n "${token_fd:-}" ]; then
    "$@" {token_fd}>&-
  else
    "$@"
  fi
}

# Only status 1 means the token is held by another run.
# Other failures end the run because retrying would never succeed.
lock_token() {
  local status=0
  flock "$@" "$token_fd" || status=$?
  if [ "$status" -gt 1 ]; then
    echo "e2e-slot $slot: could not lock a run token (flock exit status $status); slot runs need flock, part of util-linux" >&2
    exit 2
  fi
  return "$status"
}

# Takes one of E2E_MAX_CONCURRENT lock files (token_fd stays open on it until this script exits).
take_run_token() {
  local max="${E2E_MAX_CONCURRENT:-6}" tokens="$snapshots/tokens" i round=0 said=0
  [ "$max" -gt 0 ] || return 0
  mkdir -p "$tokens"
  while :; do
    for ((i = 1; i <= max; i++)); do
      exec {token_fd}<>"$tokens/token-$i"
      if lock_token -n; then
        printf 'slot %s, pid %s, since %s: %s\n' "$slot" "$$" "$(date +%H:%M:%S)" "$*" >"$tokens/token-$i"
        return 0
      fi
      exec {token_fd}>&-
    done
    if [ "$said" = 0 ]; then
      echo "e2e-slot $slot: waiting: all $max e2e runs this machine allows (E2E_MAX_CONCURRENT) are going; each file in $tokens names its last holder" >&2
      said=1
    fi
    # Block on one token at a time, up to a second each, instead of spinning.
    i=$((round % max + 1))
    round=$((round + 1))
    exec {token_fd}<>"$tokens/token-$i"
    if lock_token -w 1; then
      printf 'slot %s, pid %s, since %s: %s\n' "$slot" "$$" "$(date +%H:%M:%S)" "$*" >"$tokens/token-$i"
      return 0
    fi
    exec {token_fd}>&-
  done
}

# One line, read whole before main runs, so nothing after it is read from a file edited meanwhile.
main "$@"; exit
