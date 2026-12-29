#!/usr/bin/env bash
# Run e2e/perf/real-work.live.spec.ts for one commit on several runner hosts and slots at once, and
# collect each run's test-results/perf/real-work/ into <out dir>/<host>-<slot>/, with the scripts
# of the build the run served in <out dir>/<host>-<slot>/served-build/assets/: what
# scripts/perf/cpuprofile-summary.mjs takes as --build (see docs/perf-and-testing.md for --maps).
#
# Usage: matrix.sh <commit> <out dir> <host>:<slot>[,<host>:<slot>...] [-- NAME=VALUE...]
#   host   a remote-test.sh host: m5, m2, mw, dev or gce (~/repos/dev/scripts/mac-runner/remote-test.sh)
#   slot   the e2e slot (scripts/e2e-slot.sh): its own homeserver (28100+n) and app port (4300+n);
#          two runs on one host need different slots, and a slot must not be in use by another session
#   NAME=VALUE  environment for the spec, passed with --env: PERF_WORKLOAD, PERF_STREAMS,
#          PERF_CPU_THROTTLE, PERF_SCENARIOS, PERF_PROFILE, ... (see the spec's header);
#          PERF_REAL_WORK=1 is always set; slot ownership and scratch settings are managed here
#
# Example:
#   scripts/perf/real-work/matrix.sh "$(git rev-parse HEAD)" /tmp/rw gce:81,gce:82 -- \
#     PERF_WORKLOAD=e2e/perf/workloads/real-work-smoke.json PERF_CPU_THROTTLE=1
#   node scripts/perf/real-work/compare.mjs --base /tmp/rw/gce-81 --head /tmp/rw/gce-82
#
# Use gce for comparable measurements; the agent stack is not verified on M5 and skips on mw.
# Run from the checkout that holds the commit; remote-test.sh transfers local commits to its clone.
# Check a MacBook's power and load first with ~/repos/machines.sh: no jobs on battery. Start more
# than 8 jobs on gce in waves. Matrix jobs use their own snapshot root, so they neither take nor see
# scripts/e2e-slot.sh's E2E_MAX_CONCURRENT tokens, and each job builds the commit itself; choose
# slot lists so the host is not overloaded while measuring.
#
# Each remote job makes private scratch in /tmp (gce and gce-dev: encrypted /work/tmp).
# Only the slot runner stops services; see docs/perf-and-testing.md for recovery.
# Exits non-zero when any run failed or left no results, and lists which.
set -euo pipefail

runner="${MRC_REMOTE_TEST:-$HOME/repos/dev/scripts/mac-runner/remote-test.sh}"
timeout_s="${MATRIX_TIMEOUT:-14400}"

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2
  exit 2
}

[ "$#" -ge 3 ] || usage
commit_ref=$1
out=$2
targets=$3
shift 3
env_args=()
if [ "$#" -gt 0 ]; then
  [ "$1" = -- ] || usage
  shift
  for assignment in "$@"; do
    case "$assignment" in
      PERF_TARGET=* | PERF_HOMESERVER=* | PERF_USERNAME=* | PERF_PASSWORD=* | PERF_ROOM=*)
        echo "matrix: ${assignment%%=*} belongs to the spec's real-data mode; this script runs the synthetic load only (run real-data jobs on the M5 directly)" >&2
        exit 2
        ;;
      E2E_SNAPSHOT_ROOT=* | E2E_AGENT_STACK_ROOT=* | E2E_AGENT_STACK_CHECKOUT=* | E2E_CHECKOUT=* | E2E_LIVE_SLOTS_DIR=* | TMPDIR=*)
        echo "matrix: ${assignment%%=*} is set by this script; it cannot be given" >&2
        exit 2
        ;;
      [A-Za-z_]*=*) env_args+=(--env "$assignment") ;;
      *) echo "matrix: not a NAME=VALUE assignment: $assignment" >&2; exit 2 ;;
    esac
  done
fi

commit=$(git rev-parse --verify "$commit_ref^{commit}")
# The remote helper provisions exactly one revision and its dependencies. Send only the current
# lifecycle scripts in argv so both head and base run with those guards, not the target runner.
helpers=$(cd "$(dirname "$0")/../.." && pwd)
guards=$(tar -czf - -C "$helpers" e2e-slot.sh e2e-rtc.sh private-dir.sh agent-stack/stack.py matrix_http.py | base64 | tr -d '\n')
# The complete SSH command is one argv entry on the submitter. Leave room for the command and flags.
if [ "${#guards}" -gt 90000 ]; then
  echo 'matrix: current lifecycle bundle is too large for remote-test exec' >&2
  exit 2
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)

pids=()
names=()
IFS=',' read -r -a entries <<<"$targets"
for entry in "${entries[@]}"; do
  host=${entry%%:*}
  slot=${entry#*:}
  [[ "$entry" =~ ^[a-z0-9][a-z0-9-]*:[0-9]{1,2}$ ]] || { echo "matrix: bad host:slot entry: $entry" >&2; exit 2; }
  name=$host-$((10#$slot))
  for seen in "${names[@]:-}"; do
    [ "$seen" != "$name" ] || { echo "matrix: $name given twice" >&2; exit 2; }
  done
  names+=("$name")
done
logs=$(mktemp -d "$out/logs.XXXXXXXX")

run_one() {
  local name=$1 host=$2 slot=$3
  local run="rw-${commit:0:8}-$name"
  local base=/tmp
  local run_env=(--env PERF_REAL_WORK=1)
  case "$host" in
    gce | gce-dev)
      base=/work/tmp
      run_env+=(--env TMPDIR=/work/tmp)
      ;;
  esac
  # --artifacts picks up test-results/ in the job's worktree, not in the slot snapshot.
  local inner
  inner='set -euo pipefail
run_dir=$(mktemp -d "$1")
run_dir=$(cd "$run_dir" && pwd -P)
echo "matrix: scratch in $run_dir" >&2
export E2E_SNAPSHOT_ROOT="$run_dir/snap" E2E_AGENT_STACK_ROOT="$run_dir/agents"
slot=$2 commit=$3
tree="$E2E_SNAPSHOT_ROOT/slot-$slot"
helpers="$run_dir/scripts"
mkdir "$helpers"
python3 -c "import base64,sys; sys.stdout.buffer.write(base64.b64decode(sys.argv[1], validate=True))" "$4" | tar -xzf - -C "$helpers"
[[ ! -e test-results && ! -L test-results ]] || exit 2
dest=test-results/perf/real-work
physical_dir() { [[ -d "$1" && $(cd "$1" && pwd -P) = "$1" ]]; }
collect() {
  # Require the expected directory, not a link at any level, and only copy regular result files.
  local src=$1 out=$2 file pattern
  shift 2
  physical_dir "$src" || return 0
  for pattern; do
    for file in "$src"/$pattern; do
      [[ -f "$file" && ! -L "$file" ]] || continue
      mkdir -p "$out"
      cp "$file" "$out/"
    done
  done
}
benchmark() {
  local slot=$1 helpers=$2 stack=scripts/agent-stack/stack.py
  if ! grep -Fq "../../scripts/agent-stack/stack.py" e2e/helpers/agentStack.ts || ! physical_dir "$PWD/scripts/agent-stack" ||
     [[ ! -f "$stack" || -L "$stack" || ! -f scripts/agent-stack/stub_model.py || ! -f e2e/perf/real-work.live.spec.ts ]]; then
    echo "matrix: incompatible real-work fixture in $MINDROOM_BUILD_VERSION; use a revision with the real-work spec and standard agentStack helper" >&2
    return 2
  fi
  # Historical multi-agent afterAll calls this path with down. Only e2e-slot may tear down.
  cat >"$stack" <<PY || return 2
import os, sys
if sys.argv[1:3] == ["$slot", "down"]:
    sys.exit(0)
if sys.argv[1:3] != ["$slot", "up"]:
    sys.exit("matrix: expected the benchmark to start its own agent stack")
os.environ["E2E_AGENT_STACK_CHECKOUT"] = os.getcwd()
os.execv(sys.executable, [sys.executable, os.environ.pop("MATRIX_AGENT_GUARD"), *sys.argv[1:]])
PY
  MATRIX_AGENT_GUARD="$helpers/agent-stack/stack.py" npx playwright test e2e/perf/real-work.live.spec.ts
}
export -f benchmark physical_dir
rc=0
E2E_CHECKOUT="$PWD" bash "$helpers/e2e-slot.sh" "$slot" --snapshot="$commit" --preview \
  bash -c '\''benchmark "$@"'\'' benchmark "$slot" "$helpers" || rc=$?
collect "$tree/$dest" "$dest" "*.json" "*.jsonl" "*.cpuprofile"
if [ -d "$dest" ]; then collect "$E2E_SNAPSHOT_ROOT/builds/$commit/assets" "$dest/served-build/assets" "*.js"; fi
if [ "$rc" = 0 ]; then
  rm -rf "$run_dir"
else
  echo "matrix: run failed, retaining $run_dir (see slot runner diagnostics before any recovery)" >&2
fi
exit "$rc"'
  "$runner" --artifacts --timeout "$timeout_s" "${run_env[@]}" "${env_args[@]}" \
    "$host" "$commit" exec bash -c "$inner" matrix "$base/$run.XXXXXXXX" "$slot" "$commit" "$guards" \
    >"$logs/$name.log" 2>&1
}

for name in "${names[@]}"; do
  run_one "$name" "${name%-*}" "${name##*-}" &
  pids+=("$!")
done

failed=()
for i in "${!names[@]}"; do
  name=${names[$i]}
  rc=0
  wait "${pids[$i]}" || rc=$?
  log="$logs/$name.log"
  # remote-test.sh names the job's result directory in its output; copy at once (others clean it up).
  if grep -q 'running the job on macbook-m5 instead' "$log" && [ "${name%-*}" != m5 ]; then
    echo "matrix: $name ran on macbook-m5 instead (battery or low disk): marked failed, not comparable (log: $log)" >&2
    failed+=("$name (ran on m5 instead)")
    continue
  fi
  results=$(sed -n 's/^mrc: test results in //p' "$log" | tail -n 1)
  if [ -n "$results" ] && [ -d "$results/perf/real-work" ]; then
    rm -rf "${out:?}/$name"
    mkdir -p "$out/$name"
    cp -a "$results/perf/real-work/." "$out/$name/"
    echo "matrix: $name exit $rc, results in $out/$name"
  else
    echo "matrix: $name exit $rc, no perf results (log: $log)" >&2
    [ "$rc" != 0 ] || rc=1
  fi
  [ "$rc" = 0 ] || failed+=("$name (exit $rc)")
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "matrix: failed: ${failed[*]}" >&2
  exit 1
fi
