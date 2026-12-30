#!/usr/bin/env bash
# Run the e2e suite against one commit, spread over several slots, and write one TSV row per spec.
#
# Usage: scripts/e2e-suite.sh [--rev <rev>] [--slots <list>] [--dev] [--out <file.tsv>] [<spec>...] [-- <playwright options>]
#        scripts/e2e-suite.sh --resume <run directory> [--slots <list>] [--out <file.tsv>] [-- <playwright options>]
#   scripts/e2e-suite.sh --slots 25-30 --out e2e-results.tsv
#   scripts/e2e-suite.sh --slots 2 e2e/threads/pinned-threads.live.spec.ts -- --repeat-each 3
#
# Every spec file is its own `scripts/e2e-slot.sh <slot> --snapshot=<rev> --preview` run: a clean
# copy of the commit (default HEAD), its production build, and a homeserver that starts empty, so
# rooms from earlier specs never crowd the account. Specs that import /src/ modules, and all of them
# with --dev, get the dev server instead. Specs that name scripts/e2e-rtc.sh (the call specs) also
# get the slot's call service (`e2e-slot.sh --rtc`). Each slot takes the next spec when it finishes one.
# Without specs, every e2e/**/*.spec.ts of the commit runs, and with E2E_PLUGIN_DIRS each one in
# those directories, as e2e-plugins/<directory name>/e2e/<spec>, always on the production build,
# whose snapshot has their copies. Playwright options default to `--retries 1`; a test that passes
# on its retry counts as flaky. --slots takes `25-30` or `2,25,26` (default 25-30). The run directory ($E2E_SNAPSHOT_ROOT/suite-<commit>-<time>.<id>, with logs, JSON
# reports, traces and results.tsv; the root defaults to /tmp/mindroom-client-e2e, as in
# scripts/e2e-slot.sh) is printed at the start; --out copies results.tsv there too.
# The header of scripts/e2e-results-tsv.mjs describes the columns of results.tsv; the summary names the
# specs with tests in its last one, `skipped (no service)`.
# Each start deletes the output/ and json/ of runs untouched for two days (logs and results stay).
# --resume finishes an interrupted run in its directory: the same commit and spec list, every spec
# it has no completed test result for yet, including runner-only failures (pass the Playwright
# options again if the run had its own).
set -euo pipefail
# Everything runs from main, which bash reads whole before it starts: editing this file while a
# run is in progress (a shared checkout) cannot change what that run executes next.
main() {
  helpers="$(cd "$(dirname "$0")" && pwd)"
  cd "${E2E_CHECKOUT:-$helpers/..}"

  rev=HEAD
  slot_list=25-30
  dev_all=0
  out=
  resume=
  specs=()
  playwright_options=(--retries 1)
  while [ $# -gt 0 ]; do
    case "$1" in
      --rev) rev="$2"; shift ;;
      --rev=*) rev="${1#--rev=}" ;;
      --slots) slot_list="$2"; shift ;;
      --slots=*) slot_list="${1#--slots=}" ;;
      --dev) dev_all=1 ;;
      --out) out="$2"; shift ;;
      --out=*) out="${1#--out=}" ;;
      --resume) resume="$2"; shift ;;
      --resume=*) resume="${1#--resume=}" ;;
      --) shift; playwright_options=("$@"); break ;;
      -*)
        echo "e2e-suite: unknown option $1" >&2
        exit 2
        ;;
      *) specs+=("$1") ;;
    esac
    shift
  done

  # Anchor paths to the suite checkout before a slot changes directory.
  if [[ -n "${E2E_SNAPSHOT_ROOT:-}" && "$E2E_SNAPSHOT_ROOT" != /* ]]; then
    export E2E_SNAPSHOT_ROOT="$PWD/$E2E_SNAPSHOT_ROOT"
  fi
  if [[ -n "$resume" && "$resume" != /* ]]; then
    resume="$PWD/$resume"
  fi

  if ! command -v flock >/dev/null; then
    echo 'e2e-suite: suite runs need flock, part of util-linux' >&2
    exit 2
  fi

  slots=()
  IFS=',' read -r -a slot_parts <<<"$slot_list"
  for part in "${slot_parts[@]}"; do
    if [[ "$part" =~ ^([0-9]+)-([0-9]+)$ ]]; then
      for ((n = BASH_REMATCH[1]; n <= BASH_REMATCH[2]; n++)); do slots+=("$n"); done
    elif [[ "$part" =~ ^[0-9]+$ ]]; then
      slots+=("$part")
    else
      echo "e2e-suite: bad slot list $slot_list" >&2
      exit 2
    fi
  done
  for slot in "${slots[@]}"; do
    bash "$helpers/e2e-slot.sh" "$slot" preflight
  done

  # The same default as scripts/e2e-slot.sh, whatever $TMPDIR says.
  snapshots="${E2E_SNAPSHOT_ROOT:-/tmp/mindroom-client-e2e}"
  . "$helpers/private-dir.sh"
  private_dir "$snapshots"
  if [ -n "$resume" ]; then
    run="$resume"
    [ -d "$run" ] || {
      echo "e2e-suite: $resume is not a suite run directory" >&2
      exit 2
    }
    lock_run
    [ -f "$run/manifest.tsv" ] || {
      echo "e2e-suite: $resume is not a suite run directory" >&2
      exit 2
    }
    # Runs record their commit; older ones only carry its first 12 digits in the directory name.
    rev="$(cat "$resume/commit" 2>/dev/null || basename "$resume" | sed -E 's/^suite-([0-9a-f]+)-.*/\1/')"
  fi
  sha="$(git rev-parse --verify --quiet "$rev^{commit}")" || {
    echo "e2e-suite: $rev is not a commit" >&2
    exit 2
  }
  # A resumed run keeps the spec list it started with (runs from before specs.txt ran them all).
  if [ ${#specs[@]} -eq 0 ] && [ -n "$resume" ] && [ -f "$resume/specs.txt" ]; then
    mapfile -t specs <"$resume/specs.txt"
  fi
  if [ ${#specs[@]} -eq 0 ]; then
    mapfile -t specs < <(git ls-tree -r --name-only "$sha" -- e2e | grep '\.spec\.ts$' | grep -v '^e2e/electron/' | sort)
    # And the specs in the e2e/ of each plugin directory (E2E_PLUGIN_DIRS, relative to the
    # repository), by their path in the snapshot, whose e2e-plugins/ has a copy of the directory
    # (scripts/e2e-slot.sh --preview).
    mapfile -t -d : plugin_dirs < <(printf '%s' "${E2E_PLUGIN_DIRS:-}")
    for dir in "${plugin_dirs[@]}"; do
      # Trimmed, as scripts/e2e-slot.sh takes them.
      dir="${dir#"${dir%%[![:space:]]*}"}"
      dir="${dir%"${dir##*[![:space:]]}"}"
      [ -n "$dir" ] || continue
      real="$(cd "$dir" && pwd -P)"
      if [ -d "$real/e2e" ]; then
        while IFS= read -r spec; do specs+=("e2e-plugins/$(basename "$real")/$spec"); done < <(
          cd "$real" && find e2e -name '*.spec.ts' | sort
        )
      fi
    done
  fi
  mapfile -t dev_specs < <(git grep -l "'/src/" "$sha" -- e2e | sed "s/^$sha://")
  mapfile -t rtc_specs < <(git grep -l 'scripts/e2e-rtc\.sh' "$sha" -- e2e | sed "s/^$sha://")
  # Traces, videos and reports of runs untouched for two days go; their logs and results.tsv stay.
  find "$snapshots" -mindepth 1 -maxdepth 1 -type d -name 'suite-*' -mmin +2880 -print0 |
    while IFS= read -r -d '' old; do
      if [ -z "$resume" ] || ! [ "$old" -ef "$resume" ]; then prune_run "$old"; fi
    done
  if [ -n "$resume" ]; then
    node "$helpers/e2e-results-tsv.mjs" --completed-manifest "$run/manifest.tsv" >"$run/manifest.kept"
    mv "$run/manifest.kept" "$run/manifest.tsv"
    mapfile -t specs < <(printf '%s\n' "${specs[@]}" | grep -vxF -f <(cut -f 1 "$run/manifest.tsv") || true)
  else
    run="$(mktemp -d "$snapshots/suite-${sha:0:12}-$(date +%Y%m%dT%H%M%S).XXXXXXXX")"
    lock_run
    mkdir "$run/logs" "$run/json" "$run/output"
    : >"$run/manifest.tsv"
    printf '%s\n' "${specs[@]}" >"$run/specs.txt"
  fi
  echo "$sha" >"$run/commit"
  echo "e2e-suite: ${#specs[@]} spec files of ${sha:0:12} on slots ${slots[*]}; run directory $run" >&2

  # The queue: live specs (*.live.spec.ts) first, the slowest, one line per spec
  # with the server it needs.
  {
    for spec in "${specs[@]}"; do
      server=preview
      # A plugin directory's specs run only where the snapshot has its copy.
      if { [ "$dev_all" = 1 ] && [[ "$spec" != e2e-plugins/* ]]; } ||
        printf '%s\n' "${dev_specs[@]}" | grep -qxF "$spec"; then server=dev; fi
      case "$spec" in *.live.spec.ts) rank=0 ;; *) rank=1 ;; esac
      printf '%s\t%s\t%s\n' "$rank" "$server" "$spec"
    done
  } | sort -k1,1 -k3,3 | cut -f2- >"$run/queue"

  next_spec() {
    (
      flock 8
      head -n 1 "$run/queue"
      tail -n +2 "$run/queue" >"$run/queue.rest"
      mv "$run/queue.rest" "$run/queue"
    ) 8>"$run/queue.lock"
  }

  work() {
    local slot="$1" line server spec key report started status load
    trap stop_jobs INT TERM
    while line="$(next_spec)" && [ -n "$line" ]; do
      server="${line%%$'\t'*}"
      spec="${line#*$'\t'}"
      key="${spec#e2e/}"
      key="${key//\//__}"
      report="$run/json/$key.json"
      if [[ -e "$report" || -L "$report" ]]; then unlink "$report"; fi
      started=$SECONDS
      status=0
      # The machine's 1-minute load average when the spec starts, to tell load failures apart.
      load="$(node -e 'console.log(require("node:os").loadavg()[0])')"
      local options=(--snapshot="$sha")
      if [ "$server" = preview ]; then options+=(--preview); fi
      if printf '%s\n' "${rtc_specs[@]}" | grep -qxF "$spec"; then options+=(--rtc); fi
      # Playwright takes the spec as a regular expression that may match anywhere in a file's path,
      # so e2e/a.spec.ts would also pick a plugin directory's e2e/a.spec.ts: with plugin directories,
      # each run names its projects (playwright.config.ts), a plugin directory's spec, escaped, its
      # directory's, and the app's specs the app's, unless the Playwright options name projects.
      local filter="$spec" projects=()
      case "$spec" in
        e2e-plugins/*)
          filter="$(printf '%s' "$spec" | sed 's/[][\.*^$+?(){}|]/\\&/g')"
          projects=(--project="$(cut -d / -f 2 <<<"$spec")")
          ;;
        *)
          if [ -n "${E2E_PLUGIN_DIRS:-}" ]; then
            projects=(--project=chromium)
            if [ -n "${PLAYWRIGHT_WEBKIT_EXECUTABLE:-}" ]; then projects+=(--project=webkit); fi
          fi
          ;;
      esac
      if printf '%s\n' "${playwright_options[@]}" | grep -q '^--project'; then projects=(); fi
      # Keep SIGINT available to Playwright even though cancellation reaches the runner as TERM.
      set -m
      PLAYWRIGHT_JSON_OUTPUT_FILE="$report" \
        bash "$helpers/e2e-slot.sh" "$slot" "${options[@]}" \
        npx playwright test "$filter" "${projects[@]}" --reporter=list,json --output "$run/output/$key" \
        "${playwright_options[@]}" 7>&- </dev/null >"$run/logs/$key.log" 2>&1 &
      set +m
      wait "$!" || status=$?
      printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$spec" "$report" "$run/logs/$key.log" "$server" \
        "$status" "$load" >>"$run/manifest.tsv"
      echo "e2e-suite: slot $slot $spec ($server) exit $status in $((SECONDS - started)) s" >&2
      if [ "$status" -ne 0 ] && ! bash "$helpers/e2e-slot.sh" "$slot" preflight; then
        echo "e2e-suite: retiring slot $slot after a failed attempt" >&2
        return 1
      fi
    done
  }

  local workers=() worker worker_failed=0
  trap stop_jobs INT TERM
  set -m
  for slot in "${slots[@]}"; do work "$slot" & workers+=("$!"); done
  set +m
  for worker in "${workers[@]}"; do wait "$worker" || worker_failed=1; done

  node "$helpers/e2e-results-tsv.mjs" --manifest "$run/manifest.tsv" >"$run/results.tsv"
  if [ -n "$out" ]; then cp "$run/results.tsv" "$out"; fi
  echo "e2e-suite: results in $run/results.tsv" >&2
  awk -F'\t' 'NR > 1 { p += $2; f += $3; s += $4; k += $6; n += $10; if ($3 > 0) files++
      if ($10 > 0) lacking = lacking " " $1 }
    END { printf "e2e-suite: %d passed, %d failed in %d spec files, %d flaky, %d skipped", p, f, files, k, s
      if (n > 0) printf ", %d skipped for a missing service:%s", n, lacking
      printf "\n"; exit (f > 0) }' "$run/results.tsv" >&2 || return
  return "$worker_failed"
}

prune_run() (
  local old="$1" lock="$1/run.lock" recent
  local -a age=(-maxdepth 0)
  [[ ! -L "$lock" && ( ! -e "$lock" || -f "$lock" ) ]] || return 0
  if [ ! -e "$lock" ]; then
    recent=$(find "$old" "${age[@]}" ! -mmin +2880 -print -quit)
    [ -z "$recent" ] || return 0
    # Creating a legacy run's lock updates the directory mtime, so recheck its other entries.
    age=(-mindepth 1 -maxdepth 1 ! -name run.lock)
  fi
  exec 6<>"$lock" || return 0
  flock -n 6 || return 0
  recent=$(find "$old" "${age[@]}" ! -mmin +2880 -print -quit)
  if [ -z "$recent" ]; then rm -rf -- "$old/output" "$old/json"; fi
)

lock_run() {
  # Keep the queue, reports and manifest private to one suite through runner teardown.
  exec 7<>"$run/run.lock"
  flock -n 7 || { echo "e2e-suite: run directory is locked ($run)" >&2; exit 2; }
}

# The suite signals its workers; a worker only signals its active slot runner, then exits.
stop_jobs() {
  trap '' INT TERM
  local pid
  for pid in $(jobs -p); do kill -TERM "$pid" 2>/dev/null || true; done
  wait || true
  exit 130
}

# One line, read whole before main runs, so nothing after it is read from a file edited meanwhile.
main "$@"; exit
