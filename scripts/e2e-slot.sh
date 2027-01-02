#!/usr/bin/env bash
# Run a command against an isolated end-to-end environment, so several runs can share a machine.
#
# Usage: scripts/e2e-slot.sh <slot 0-99> [--snapshot[=<rev>]] [--preview] [--fresh] [--rtc] <command...>
#   scripts/e2e-slot.sh build [<rev>] # prepare the shared preview build without using a slot
#   scripts/e2e-slot.sh 3 just e2e e2e/account/password-login.spec.ts
#   scripts/e2e-slot.sh 3 --preview npx playwright test e2e/threads/pinned-threads.live.spec.ts
#   scripts/e2e-slot.sh 3 --rtc --preview npx playwright test e2e/calls/calls.spec.ts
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
# homeserver with `up`, and deletes the file once `down` has stopped every part. Ordinary runs
# take an exclusive claim in that same directory, independent of E2E_SNAPSHOT_ROOT.
set -euo pipefail
# Everything runs from main, which bash reads whole before it starts: editing this file while a
# run is in progress (a shared checkout) cannot change what that run executes next. The scripts it
# sources (scripts/private-dir.sh) or runs are read when the run reaches them.
main() {
  slot="${1:?slot number}"
  shift
  runner="$(CDPATH= cd "$(dirname "$0")" && pwd)"
  cd "${_E2E_GATE_CHECKOUT:-$runner/..}"
  unset _E2E_GATE_CHECKOUT
  repo="$PWD"
  . "$runner/private-dir.sh"
  trap interrupt_slot INT TERM
  if [ "$slot" = build ]; then
    setup_snapshots
    unset E2E_PLUGIN_DIRS MINDROOM_CLIENT_PLUGINS
    tree="$(mktemp -d "$snapshots/build-source.XXXXXXXX")"
    trap 'rm -rf -- "$tree"' EXIT
    resolve_snapshot "${1:-HEAD}"
    run_child unpack_snapshot
    run_child build_preview "$sha"
    exit
  fi
  [[ "$slot" =~ ^[0-9]{1,2}$ ]] || fail 'expected a slot number 0-99'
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
  while [ $# -gt 0 ]; do
    case "$1" in
      --snapshot) snapshot_rev=HEAD ;;
      --snapshot=*) snapshot_rev="${1#--snapshot=}" ;;
      --preview) preview=1 ;;
      --fresh) fresh=1 ;;
      --rtc) rtc=1 ;;
      --*)
        echo "e2e-slot: unknown option $1" >&2
        exit 2
        ;;
      *) break ;;
    esac
    shift
  done
  [ $# -gt 0 ] || {
    echo 'e2e-slot: no command given' >&2
    exit 2
  }
  if [ "$preview" = 1 ] && [ -z "$snapshot_rev" ]; then snapshot_rev=HEAD; fi
  if [ -n "$snapshot_rev" ]; then fresh=1; fi

  # The homeserver definition: the checkout's, or after `cd "$tree"` below the snapshot's own, so
  # uncommitted edits to it never reach a snapshot run either.
  compose_file="$repo/e2e/docker-compose.yaml"
  compose() { docker compose -f "$compose_file" "$@"; }

  agent_stack_down() { python3 "$runner/agent-stack/stack.py" "$slot" down; }

  if [ "$1" = down ]; then
    # Each part is tried; the exit status says whether all stopped.
    status=0
    compose down --volumes --remove-orphans || status=1
    agent_stack_down || status=1
    bash "$runner/e2e-rtc.sh" "$slot" down || status=1
    exit "$status"
  fi
  if [ "$1" = up ]; then
    compose --progress quiet down --volumes --remove-orphans
    compose --progress quiet up -d --wait
    exit
  fi

  # A separate reservation directory is only for isolated tests.
  live_dir="${E2E_LIVE_SLOTS_DIR:-/tmp/mindroom-slots}"
  [[ "$live_dir" = /* ]] || live_dir="$repo/$live_dir"
  live="$live_dir/$slot.live.json"
  agent_root="${E2E_AGENT_STACK_ROOT:-/tmp/mindroom-client-agents}"
  [[ "$agent_root" = /* ]] || agent_root="$repo/$agent_root"
  export E2E_AGENT_STACK_ROOT="$agent_root"
  if [[ -e "$live" || -L "$live" ]]; then fail "a live deployment or E2E run claims the slot ($live)"; fi
  if [ "$1" = preflight ]; then
    run_child check_idle
    exit
  fi
  setup_snapshots
  take_run_token "$@"
  private_dir "$live_dir"
  trap cleanup_slot EXIT
  claim="$(mktemp "$live_dir/.e2e-$slot.XXXXXXXX")"
  # Non-JSON text carries recovery details but is ignored by live.py's deployment listing.
  # Publish the complete record at the same path that live.py creates with O_EXCL.
  printf 'pid=%s command=e2e-slot.sh %s (fresh=%s preview=%s rtc=%s)\n' \
    "$$" "$slot" "$fresh" "$preview" "$rtc" >"$claim"
  python3 -c 'import os, sys; os.link(*sys.argv[1:])' "$claim" "$live" || fail "cannot claim $live"
  published=1
  if [ "$fresh" = 1 ]; then run_child check_idle; fi

  if [ -n "$snapshot_rev" ]; then
    resolve_snapshot "$snapshot_rev"
    tree="$snapshots/slot-$slot"
    require_slot
    rm -rf -- "$tree"
    mkdir -p "$tree"
    run_child unpack_snapshot
    # A server already listening on the slot port serves other code: do not reuse it.
    export E2E_REUSE_EXISTING_SERVER=0
    echo "e2e-slot $slot: snapshot of ${sha:0:12} in $tree" >&2
    if [ "$preview" = 1 ]; then
      build_key="$sha"
      if [[ -n "${E2E_PLUGIN_DIRS:-}${MINDROOM_CLIENT_PLUGINS:-}" ]]; then
        # Plugin inputs are unpinned, so their copied inputs and build belong to this slot.
        build_key="slot-$slot"
        require_slot
        rm -rf "$snapshots/builds/$build_key"
        mkdir -p "$tree/e2e-plugins"
        declare -A plugin_copies=()
        copy_plugin_dirs E2E_PLUGIN_DIRS :
        copy_plugin_dirs MINDROOM_CLIENT_PLUGINS ,
      fi
      run_child build_preview "$build_key"
      # Playwright and archived specs read the build path from the snapshot, next to builds/.
      export E2E_SERVER_COMMAND="npx vite preview --host 127.0.0.1 --port $E2E_APP_PORT --strictPort --outDir ../builds/$build_key"
    fi
    cd "$tree"
    compose_file="$tree/e2e/docker-compose.yaml"
    require_slot
    run_child check_idle
  fi

  # The imported scripts start their homeserver from E2E_MATRIX_COMPOSE_FILE (scripts/e2e-matrix-up.sh,
  # which scripts/appstore-fixture-up.sh calls); point them at this slot's server.
  export E2E_MATRIX_COMPOSE_FILE="${E2E_MATRIX_COMPOSE_FILE:-$compose_file}"
  # The call service of the run's own tree; its variables (E2E_LIVEKIT_SERVICE_URL, read by
  # e2e/docker-compose.yaml) must be set before the homeserver starts.
  rtc_script="$runner/e2e-rtc.sh"
  if [ -n "$snapshot_rev" ]; then rtc_script="$tree/scripts/e2e-rtc.sh"; fi
  if [ "$rtc" = 1 ]; then
    require_slot
    [ -f "$rtc_script" ] || {
      echo "e2e-slot: --rtc needs $rtc_script" >&2
      exit 2
    }
    eval "$(bash "$rtc_script" "$slot" env)"
    check_ports "$((29200 + slot))" "$((29300 + slot))" "$((29500 + slot))"
    run_child rtc_docker_idle
    [ ! -e "/tmp/mindroom-client-e2e-rtc-$slot" ] && [ ! -L "/tmp/mindroom-client-e2e-rtc-$slot" ] ||
      fail 'RTC state already exists; use another slot or stop it explicitly'
  fi
  if [ "$fresh" = 1 ]; then
    require_slot
    reset_failed=1
    run_child compose --progress quiet down --volumes --remove-orphans
    reset_failed=0
  fi
  if [ "$rtc" = 1 ]; then
    require_slot
    cleanup_rtc=1
    run_child bash "$rtc_script" "$slot" up
  fi
  # With --rtc, `up` also recreates a running homeserver that does not announce the call service yet.
  if [ "$fresh" = 1 ] || [ "$rtc" = 1 ] ||
    ! curl -fsS -o /dev/null "http://127.0.0.1:$E2E_MATRIX_PORT/_matrix/client/versions" 2>/dev/null; then
    require_slot
    cleanup_matrix=1
    run_child compose --progress quiet up -d --wait
  fi
  # Dev servers started for this slot do not watch files (see vite.config.js); set E2E_NO_WATCH=0 to watch.
  export E2E_NO_WATCH="${E2E_NO_WATCH:-1}"
  export CHROMIUM_PATH="${CHROMIUM_PATH:-$(command -v chromium || true)}"
  export PLAYWRIGHT_CHROMIUM_EXECUTABLE="${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-$CHROMIUM_PATH}"
  require_slot
  cleanup_agents="$fresh"
  if [[ -t 0 || -t 1 || -t 2 ]]; then
    without_token "$@"
  else
    headless_workload=1
    run_child "$@"
  fi
}

setup_snapshots() {
  # Nix shells have different TMPDIRs; snapshots, builds and tokens span those shells.
  snapshots="${E2E_SNAPSHOT_ROOT:-/tmp/mindroom-client-e2e}"
  [[ "$snapshots" = /* ]] || snapshots="$repo/$snapshots"
  private_dir "$snapshots"
}

resolve_snapshot() {
  sha="$(git rev-parse --verify --quiet --end-of-options "$1^{commit}")" || fail "$1 is not a commit"
  export MINDROOM_BUILD_VERSION="$sha"
}

unpack_snapshot() {
  git archive "$sha" | tar -x -C "$tree"
  ln -s "$repo/node_modules" "$tree/node_modules"
}

build_preview() (
  build="$snapshots/builds/$1"
  mkdir -p "$snapshots/builds"
  exec 9>"$build.lock"
  flock 9
  if [ ! -e "$build/.complete" ]; then
    echo "e2e-slot $slot: building ${sha:0:12} into $build" >&2
    partial="$build.partial"
    if [[ "$1" = slot-* ]]; then require_slot; fi
    rm -rf "$partial"
    cd "$tree"
    if ! {
      npx vite build --outDir "$partial" --emptyOutDir &&
        E2E_FIXTURE_PAGES=1 npx vite build --outDir "$partial"
    } >"$build.log" 2>&1; then
      tail -n 30 "$build.log" >&2
      fail "the build failed; its log is $build.log"
    fi
    if [[ "$1" = slot-* ]]; then require_slot; fi
    touch "$partial/.complete"
    rm -rf "$build"
    mv "$partial" "$build"
  fi
  touch "$build"
  # Prune unused commit builds; a slot replaces its own plugin build on its next use.
  find "$snapshots/builds" -mindepth 1 -maxdepth 1 -type d ! -name 'slot-*' -mmin +1440 -exec rm -rf {} +
)

fail() { echo "e2e-slot $slot: $*" >&2; exit 2; }

check_ports() {
  python3 - "$slot" "$@" <<'PYTHON'
import errno
import socket
import sys
import time

slot, *ports = sys.argv[1:]
wait = {"--wait": 2, "--wait-matrix": 10}.get(ports[0], 0)
if wait:
    ports.pop(0)
for value in dict.fromkeys(ports):
    if not (value.isascii() and value.isdecimal() and len(value) <= 5 and 0 < int(value) < 65536):
        sys.exit(f"e2e-slot {slot}: invalid TCP port {value!r}")
    port = int(value)
    deadline = time.monotonic() + wait
    while True:
        with socket.socket() as probe:
            probe.settimeout(0.2)
            if probe.connect_ex(("127.0.0.1", port)) == errno.ECONNREFUSED:
                break
        if time.monotonic() >= deadline:
            sys.exit(f"e2e-slot {slot}: port {port} is busy or unknown; pick another slot")
        time.sleep(0.1)
PYTHON
}

# Bound read-only Docker probes even when the daemon stops answering.
docker_ps() {
  python3 -c '
import subprocess, sys
try:
    sys.exit(subprocess.run(["docker", "ps", "--all", *sys.argv[1:]], timeout=10).returncode)
except subprocess.TimeoutExpired:
    sys.exit("docker ps did not finish within 10 seconds")
' "$@"
}

check_idle() {
  local states app_port="${E2E_PORT-$E2E_APP_PORT}"
  check_ports "$E2E_APP_PORT" "$E2E_MATRIX_PORT" "$app_port"
  if [ "$app_port" -eq "$E2E_MATRIX_PORT" ]; then fail 'app and Matrix ports must differ'; fi
  states=$(docker_ps --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" --format 'state={{.State}}') ||
    fail "cannot inspect Compose project $COMPOSE_PROJECT_NAME"
  [[ -z "$states" || "$states" =~ ^state=exited($'\n'state=exited)*$ ]] ||
    fail "Compose project $COMPOSE_PROJECT_NAME is active or unknown; pick another slot"
  [[ ! -e "$agent_root/slot-$slot" && ! -L "$agent_root/slot-$slot" ]] ||
    fail "agent state exists at $agent_root/slot-$slot; pick another slot"
}

rtc_docker_idle() {
  local names
  names=$(docker_ps --filter "name=^/mindroom-client-e2e-rtc-$slot-livekit$" --format '{{.Names}}') &&
    [ -z "$names" ] || fail 'cannot confirm that the slot has no LiveKit container'
}

owns_slot() {
  [[ -f "$claim" && ! -L "$claim" && -f "$live" && ! -L "$live" && "$claim" -ef "$live" ]]
}

require_slot() { owns_slot || fail "lost the slot claim ($live)"; }

stop_owned() {
  local failed="${reset_failed:-0}"
  step() { (owns_slot && without_token "$@") || failed=1; }
  if [ "${cleanup_rtc:-0}" = 1 ]; then
    step bash "$rtc_script" "$slot" down
    # The legacy helper ignores removal failures and does not wait for auth to stop.
    step rtc_docker_idle
    step check_ports --wait "$((29500 + slot))"
  fi
  if [ "${cleanup_matrix:-0}" = 1 ]; then
    if [ "$fresh" = 1 ]; then
      step compose down --volumes --remove-orphans
      # The host port forwarder can outlive Compose (e.g. on Colima).
      step check_ports --wait-matrix "$E2E_MATRIX_PORT"
    elif [ "$rtc" = 1 ]; then
      # The persistent homeserver stops advertising the removed call service.
      E2E_LIVEKIT_SERVICE_URL='' step compose --progress quiet up -d --wait
    fi
  fi
  if [ "${cleanup_agents:-0}" = 1 ]; then
    step agent_stack_down
    step check_ports --wait "$E2E_APP_PORT" "${E2E_PORT-$E2E_APP_PORT}"
  fi
  [ "$failed" = 0 ] && [ "${forced_abort:-0}" = 0 ]
}

cleanup_slot() {
  trap '' INT TERM
  [ -n "${claim:-}" ] || return 0
  if owns_slot && stop_owned && owns_slot && unlink "$live"; then
    unlink "$claim"
  elif owns_slot; then
    echo "e2e-slot $slot: teardown failed; keeping $live (same inode as $claim) for manual recovery" >&2
    exit 125
  else
    unlink "$claim"
    if [ "${published:-0}" = 1 ]; then
      echo "e2e-slot $slot: lost the slot claim ($live); leaving the current slot untouched" >&2
      exit 125
    fi
  fi
}

# Headless work gets its own process group so cancellation can reach descendants as well.
run_child() {
  set -m
  (set +m; trap : INT TERM; without_token "$@") &
  set +m
  wait "$!"
}

interrupt_slot() {
  trap '' INT TERM
  local pid sig i rounds delay
  pid=$(jobs -p)
  if [ -n "$pid" ]; then
    for sig in INT TERM KILL; do
      kill "-$sig" -- "-$pid" 2>/dev/null || break
      [ "$sig" != KILL ] || break
      rounds=20 delay=0.1
      if [ "${headless_workload:-0}" = 1 ]; then
        # Allow Playwright's default 60s hook timeout plus time to stop its detached web server.
        if [ "$sig" = INT ]; then rounds=65 delay=1; else forced_abort=1; fi
      fi
      for ((i = 0; i < rounds; i++)); do
        kill -0 -- "-$pid" 2>/dev/null || break 2
        sleep "$delay"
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
