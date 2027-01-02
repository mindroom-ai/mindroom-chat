# Performance and testing scripts

Operational reference for the performance tools under `scripts/perf/` and the testing, isolation, and verification scripts under `scripts/`. For setup, `just` recipes, and native shell builds, see [`development.md`](development.md) and [`AGENTS.md`](../AGENTS.md).

## Performance scripts (`scripts/perf/`)

| Script / directory                                                                                        | Purpose                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/perf/bundle-report.mjs`                                                                          | Measure and attribute JS and CSS sizes (raw/gzip/brotli) and check the [gzip budgets](#bundle-size-and-other-perf-tools).                 |
| `scripts/perf/replay/` (`capture.mjs`, `anonymize.mjs`, `fidelity.mjs`, `multiplier.mjs`, `server.mjs`)   | Capture real Matrix/MindRoom activity read-only, replace its content, and replay it locally with `K`x threads, `R`x rooms, and `S`x speed |
| `scripts/perf/real-work/` (`driver.py`, `matrix.sh`, `compare.mjs`, `test_driver.py`, `compare.test.mjs`) | Drive synthetic streaming agent workloads against `agent-stack`, orchestrate multi-slot remote runs, and compare commits                  |
| `scripts/perf/cpuprofile-summary.mjs`                                                                     | Summarize `.cpuprofile` self/total times and de-minify production frames using matching sourcemaps                                        |
| `scripts/perf/trace-summary.mjs`                                                                          | Summarize renderer main-thread (`CrRendererMain`) self and total time from Chrome `.trace.json` files                                     |
| `scripts/perf/seed-large-room.py`                                                                         | Seed a large threaded room on a disposable slot for `e2e/timeline/perf-large-room-streaming.live.spec.ts`                                 |
| `scripts/perf/webkit-insert-probe.mjs`                                                                    | Benchmark and bisect message-row insertion and style-invalidation cost in Chromium and WebKit without a homeserver                        |

### Real-activity replay harness (`scripts/perf/replay/`)

#### Privacy and safety

- **Local-only captures and raw replay outputs outside git:** pass a fresh private subdirectory outside any git repository or worktree (for example `/tmp/mindroom-replay-capture` or `~/.cache/mindroom-replay/<name>`, never a shared parent like `/tmp` or `~/.cache` itself). `capture.mjs` refuses paths inside a git repo, runs `chmod 0700` on `--out` (and creates `blobs/` with mode `0700`), and passes creation mode `0600` when writing files (`manifest.json`, `snapshot.json`, `live.jsonl`, `previews.json`, `blobs/*`; pre-existing files are not re-permissioned).
  Never commit, upload, or share captures or raw replay outputs (`--print-ready` emits captured `userId` and `roomName`, plus a per-run replay `password` and `accessToken`; `PERF_TRACE=1` writes raw Chrome traces; failed scenarios can include error text in result JSON); keep raw outputs private outside git and share only reviewed aggregates.
- **Dedicated temporary capture device:** live capture (`--duration > 0`) calls `GET /_matrix/client/v3/sync?since=...`, which advances the homeserver's sync cursor and acknowledges to-device messages on that device. Always create a fresh temporary login/device, pass `--device-id <id>` matching `/_matrix/client/v3/account/whoami`, never reuse an active MindRoom Chat session token, and log out or delete the capture device afterwards (or pass `--duration 0` for a snapshot-only capture).
- **Personal machines only:** never capture real data or run real-data replay benchmarks on shared runners (`gce`) or work machines (`mw`).
- **Read-only capture and loopback isolation:** `capture.mjs` issues `GET` requests only, passing `set_presence=offline` on `/v3/sync` requests (no filter creation, posts, receipts, or presence flips). `server.mjs` binds strictly to `127.0.0.1`, generates a per-run random password and bearer token, restricts CORS to loopback origins, and rejects non-loopback `Host` headers (`403`). Playwright external mode runs in Chromium only and blocks non-loopback HTTP, WebSockets, redirects (via a closed loopback proxy), and non-proxied WebRTC UDP.

#### Capturing a bundle (`scripts/perf/replay/capture.mjs`)

```bash
MINDROOM_CAPTURE_TOKEN="<temp-device-token>" \
  node scripts/perf/replay/capture.mjs \
  --homeserver https://matrix.example.test \
  --device-id CAPTURE_DEV_1 \
  --out /tmp/mindroom-replay-capture \
  --duration 60
```

| Option                 | Default                      | Description                                                                                                                                                                                     |
| ---------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--homeserver <url>`   | required                     | Matrix homeserver base URL                                                                                                                                                                      |
| `--token-file <path>`  | none                         | File containing bearer token (when omitted, reads token value from `$MINDROOM_CAPTURE_TOKEN`)                                                                                                   |
| `--device-id <id>`     | required if `--duration > 0` | Must match `device_id` returned by `/_matrix/client/v3/account/whoami`                                                                                                                          |
| `--out <dir>`          | required                     | Fresh private directory outside any git repo (`chmod 0700` on `--out`, creation mode `0700` for `blobs/` and `0600` for files)                                                                  |
| `--rooms <id1,id2>`    | all joined non-space rooms   | Comma-separated room IDs limiting per-room backfill (`threads`, `threadRelations`, `messagesTail`, `members`); `/v3/sync` still captures state, timeline, and live data from other joined rooms |
| `--thread <eventId>`   | none                         | With exactly one `--rooms` ID, fetch that root and all available relations, including replies, edits, and silent scheduled runs.                                                                |
| `--previews`           | off                          | Fetch link-card and favicon metadata for the links the app previews in captured messages and long-text sidecars.                                                                                |
| `--duration <sec>`     | `60`                         | Live `/v3/sync` long-poll duration in seconds (`0` for snapshot-only)                                                                                                                           |
| `--max-threads <n>`    | `600`                        | Maximum thread roots paginated per focused room via `/v1/rooms/{r}/threads`                                                                                                                     |
| `--heavy-threads <n>`  | `25`                         | Top threads per focused room backfilled via `/v1/rooms/{r}/relations/{root}/m.thread` (up to 1000 replies each)                                                                                 |
| `--max-blobs <n>`      | `500`                        | Max referenced `mxc://` blobs downloaded (prioritizing `io.mindroom.long_text` sidecars)                                                                                                        |
| `--max-blob-bytes <n>` | `2097152` (2 MiB)            | Per-blob size limit; aborts immediately on oversized `Content-Length`, or stops streaming once read bytes exceed the cap                                                                        |

Bundle layout written to `--out`: `manifest.json` (metadata, viewer MXID, `primaryRoomId`, stats, `blobIndex`), `snapshot.json` (`initialSync` plus per-room `threads`, `threadRelations`, `messagesTail`, `members`), `live.jsonl` (`{ tauMs, response }` incremental sync entries), `blobs/<sha256>`, and with `--previews` also `previews.json`.
With `--thread`, both snapshot and incremental sync retain only the selected room and account data, and capture does not backfill other thread roots.
If the homeserver does not return at least two levels of relations, capture walks each relation's descendants and fails if a child page cannot be read.
`previews.json` keys link cards by minute and URL without the fragment, and keys favicon previews by URL alone.
A replay without `--keep-timestamps` asks for other minutes, so the server then serves any captured card for the URL.
Media referenced by previews, inline HTML images, and encrypted inline media entries all count toward `--max-blobs`.
Failed preview requests are omitted.
`manifest.stats.blobsSkipped` counts referenced blobs not saved, including count limits and failed downloads, and `manifest.stats.blobsTooLarge` counts those that exceeded `--max-blob-bytes`.
Capture warns whenever it skips a blob.

#### Clone one thread without its content

Use a dedicated capture token file and new private directories outside Git on your own machine.
Replace the example homeserver and placeholder IDs before running these commands.

```bash
node scripts/perf/replay/capture.mjs --homeserver https://matrix.example.test \
  --token-file "$HOME/.cache/replay-device-token" --out "$HOME/.cache/replay-private" \
  --duration 0 --rooms '!room:example.test' --thread '$root' --previews
node scripts/perf/replay/anonymize.mjs --in "$HOME/.cache/replay-private" --out "$HOME/.cache/replay-clone"
node scripts/perf/replay/fidelity.mjs --source "$HOME/.cache/replay-private" --clone "$HOME/.cache/replay-clone"
node scripts/perf/replay/server.mjs --capture "$HOME/.cache/replay-clone" --keep-timestamps --print-ready
```

Use the printed URL and credentials to sign in to the loopback replay server.
The fidelity command reports counts and JSON paths rather than printing thread content.
Pass `--kept <private file>` to write the matched words and digit runs to a new private audit file.
Identical short digit runs can occur by chance, so the audit is not proof of a leak or proof that a clone is safe to share.
Clones replace content with stand-ins but retain typed metadata such as event timestamps, status values, media geometry, and counts.
The surrogate text approximates Inter widths rather than reproducing line breaks exactly.
Live capture that starts mid-publisher may lack the documents needed to recalculate splice offsets, which the anonymizer counts as `unmapped_live_splices`.
Unsupported media, unavailable sidecars, and unknown protocol fields can lose fidelity or block cloning rather than silently revealing the original.
Only fields that hold a fixed status or type keep their value, and only when the source in `src/app` mentions that word, so clone with the checkout you want to test.
Names and values that a person, a model, or a page chose are always replaced, including form answers and tool arguments.
A message field that neither the app nor the anonymizer knows stops the clone.
An unknown field in account data or room state is scrubbed without blocking, because it does not draw the thread.
Encrypted events cannot be cloned.
Stand-ins for pictures, audio, and video need `ffmpeg` and `ffprobe` on the `PATH`; without them such files become random bytes of the same size.
Do not publish the anonymized clone either: it still preserves timestamps, lengths, and word shapes.

#### Running replay benchmarks (`e2e/perf/real-work.live.spec.ts`)

Replay mode runs inside `PERF_TARGET=external` (Chromium only; any other engine throws before launching a browser). All 7 scenarios run (`compact-idle`, `compact-scroll`, `thread-open`, `thread-idle`, `thread-type`, `switch`, `cold-load`), plus `soak` when `PERF_SOAK=1`:

```bash
PERF_REAL_WORK=1 PERF_TARGET=external \
  PERF_REPLAY_CAPTURE=/tmp/mindroom-replay-capture \
  PERF_MULTIPLY_THREADS=4 PERF_MULTIPLY_ROOMS=1 PERF_REPLAY_SPEED=1 \
  PERF_CPU_THROTTLE=1,4 \
  just e2e-slot 12 --snapshot --preview npx playwright test --project=chromium e2e/perf/real-work.live.spec.ts
```

- **Replay env vars:** `PERF_REPLAY_CAPTURE` (bundle directory), `PERF_MULTIPLY_THREADS` (default `1`), `PERF_MULTIPLY_ROOMS` (default `1`), `PERF_REPLAY_SPEED` (default `1`, minimum `0.01`).
- **Spec knobs:** `PERF_CPU_THROTTLE` (comma-separated rates, default `1,4`), `PERF_SCENARIOS` (comma-separated subset, default all), `PERF_VIEWPORT` (`phone` for 390x844 touch, default 1440x900), `PERF_PROFILE=1` (writes `<label>.cpuprofile`), `PERF_TRACE=1` (writes `<label>.trace.json`), `PERF_SOAK=1` (adds `soak` alternating 60s Compact / 60s thread; fails if heap grows > 50 MB), `PERF_SOAK_MINUTES` (default `20`), `PERF_SOAK_GC=1` (forces GC before each 5s soak sample).
- **Results and comparison:** results go to `test-results/perf/real-work/<scenario>-<engine>-<throttle>x-<suffix>.json`, where `<suffix>` is `replay-<K>x` (plus `-<R>r` if `R > 1` and `-speed<S>` if `S != 1`). Replay results store a per-scenario aggregate derived from overlapping 5s telemetry windows in `achieved` with `target: null`, so `scripts/perf/real-work/compare.mjs` compares medians across runs without applying the synthetic fixed-stream 80% shortfall exclusion. `compare.mjs` excludes only results with `driverExit`, `failed`, or synthetic shortfall (`target > 0` with missing streaming telemetry or `achieved.streaming < 0.8 * target`); note that a replay `soak` failure on the 50 MB heap assertion happens after writing its JSON, so `compare.mjs` does not auto-exclude it.

#### Standalone replay server and multiplier (`server.mjs`, `multiplier.mjs`)

Run `server.mjs` directly to inspect or test against a multiplied capture:

```bash
node scripts/perf/replay/server.mjs --capture /tmp/mindroom-replay-capture \
  --port 0 --multiply-threads 4 --multiply-rooms 2 --speed 1 --print-ready
```

- **CLI options:** `--capture <dir>` (required), `--port <n>` (default `0`, ephemeral on `127.0.0.1`), `--multiply-threads <K>` (default `1`), `--multiply-rooms <R>` (default `1`), `--speed <S>` (default `1`), `--stats-file <path>` (5s JSONL telemetry matching `driver.py`), `--target-room <roomId>` (primary room override), `--print-ready` (prints one JSON handshake line on stdout with `url`, `userId`, `username`, `password`, `accessToken`, `roomId`, `roomName`, `multiplyThreads`, `multiplyRooms`, `speed`, `statsFile`).
- **Faithful timestamps:** `--keep-timestamps` keeps captured `origin_server_ts` values instead of shifting them to the time of replay and requires one room copy, one thread copy, and `--speed 1`.
  Recorded live traffic plays once in this mode and does not loop.
- **Delayed media:** `--preview-delay-ms <n>` and `--media-delay-ms <n>` (both default `0`) add fixed delays to URL previews and media downloads or thumbnails respectively, so layout changes on late arrival can be tested.
- **Control routes** (require `Authorization: Bearer <accessToken>`): `GET /__replay/status` returns replay state and counters; `POST /__replay/reset` resets the replay timeline while keeping `syncSeq` monotonic.
- **How `multiplier.mjs` works:**
  - Staggers `K` in-room thread copies deterministically across `durationMs` (`offsetMs = floor((k / K) * durationMs)`) in the primary/target room (and its `R` room copies), and clones non-space rooms `R`x (`!local__r{r}:domain`, duplicating `m.space.child` links in parent spaces), interleaving cloned timeline history in ascending `origin_server_ts` order.
  - Mints generation-scoped IDs for live-created events (`$id__r{r}_k{k}_g{gen}`) so looped playback never emits duplicate `event_id`s, while snapshot-era events use `$id__r{r}_k{k}` (copy `(0, 0)` keeps original IDs).
  - Remaps pointers copy-on-write (sharing heavy bodies/tool traces by reference): Matrix relations/summaries (`m.relates_to`, `m.replace`, `m.thread`, `redacts`, `m.room.pinned_events`), MindRoom content/state (`io.mindroom.fork`, `io.mindroom.ui_action`, `io.mindroom.tool_approval`, `com.mindroom.voice_source_event_id`, `io.mindroom.pinned_canvases`, `com.mindroom.thread.tags`, `io.mindroom.thread_summary`, `com.mindroom.scheduled.task`, `com.mindroom.scheduled.slot`), and `m.receipt`. Each schedule slot copy keeps its state key across replay cycles while its logical task ID gets a new generation.
  - Merges agent-keyed room state (`io.mindroom.background_jobs` and `io.mindroom.active_runs`, in both `state.events` and timeline state events) across copies `k = 0..K-1` per `(roomId, agentUserId)`, summing totals, unioning `threads[]`, and re-stamping timestamps so active runs never TTL-expire.
  - Materializes `LiveDocs` across warmup deltas (`tauMs <= offsetMs`) for `io.mindroom.live` (and `io.mindroom.subagents`) so mid-stream clients always receive a valid `snapshot` frame with monotonic `sid` and contiguous `seq` before subsequent `delta`s.

#### Replay tests

```bash
node --test scripts/perf/replay/{replay,anonymize,fidelity}.test.mjs  # also run by `just script-tests`
npx vitest run scripts/perf/replay/sdk-integration.test.ts  # also run by `just test`
```

### CPU profiles and Chrome traces

- **`scripts/perf/cpuprofile-summary.mjs`**: prints top self and total times from a `.cpuprofile` (`PERF_PROFILE=1` in `real-work.live.spec.ts` or `PERF_CPU_PROFILE=1` in `client-speed.live.spec.ts`):
  ```bash
  node scripts/perf/cpuprofile-summary.mjs <file.cpuprofile> \
    [--maps <sourcemap-dist> --build <served-dist>] [--top 30] [--callers '<regex>']
  ```
  To de-minify production frames, build matching sourcemaps in a clean archive copy without `.git` so `MINDROOM_BUILD_VERSION` and chunk layout match the served build (`matrix.sh` saves `served-build/assets/` beside results for `--build`):
  ```bash
  git archive <commit> | tar -x -C <copy> && ln -s "$PWD/node_modules" <copy>/node_modules
  (cd <copy> && MINDROOM_BUILD_VERSION=<commit> npx vite build --sourcemap --outDir maps --emptyOutDir)
  ```
  Stderr chunk-mismatch warnings mean either `--build` is missing a chunk whose stem matches multiple maps (those frames remain minified) or a sourcemap chunk's code differs from the served chunk (frames may resolve to a neighboring function; rebuild until the warning clears).
- **`scripts/perf/trace-summary.mjs`**: reports busiest `CrRendererMain` self time (excluding nested children) and total time by event from a `.trace.json` (`PERF_TRACE=1`):
  ```bash
  node scripts/perf/trace-summary.mjs <file.trace.json> [--top 20]
  ```

### Synthetic real-work load (`scripts/perf/real-work/`)

- **Synthetic mode** (`e2e/perf/real-work.live.spec.ts` with `PERF_REAL_WORK=1` and `PERF_TARGET` unset): runs `driver.py` against a slot's `agent-stack` using `PERF_WORKLOAD` (default `e2e/perf/workloads/real-work-census.json`; other profiles: `real-work-smoke.json`, `real-work-live.json`, `real-work-50.json`, `real-work-50-agents.json`) and `PERF_STREAMS` (comma-separated stream targets, default the profile's `live.streams`).
- **Static external mode** (`PERF_REAL_WORK=1 PERF_TARGET=external` without `PERF_REPLAY_CAPTURE`, Chromium only): measures an already-populated local account using `PERF_HOMESERVER` (`127.0.0.1` or `localhost` only), `PERF_USERNAME`, `PERF_PASSWORD`, and `PERF_ROOM`. Runs 5 scenarios (`thread-open`, `thread-type`, `switch`, `cold-load`, `compact-scroll`) with suffix `-external` and `target: null`.
- **`driver.py`**: drives `#work` turns against the stub backend in two phases:
  ```bash
  python3 scripts/perf/real-work/driver.py --stack <state.json> --profile <profile.json> \
    --phase history|live [--history <file>] [--streams N] [--seconds S] [--ramp S] [--seed N] --out <file>
  ```
  Defaults: `--ramp 0`, `--seed 1`; `--phase live` requires `--history`, writes 5s JSONL telemetry to `--out`, and exits `0` on clean stop, `1` on setup or unrecoverable sync-gap backfill error, or `2` on sustained shortfall (< 80% of target streams; transient `/sync` errors are retried).
- **`matrix.sh`**: runs synthetic `real-work.live.spec.ts` in parallel across remote `host:slot` targets via `MRC_REMOTE_TEST` (default `~/repos/dev/scripts/mac-runner/remote-test.sh`, timeout `MATRIX_TIMEOUT` default `14400`s) and copies results plus `served-build/assets/`:
  ```bash
  scripts/perf/real-work/matrix.sh <commit> <out-dir> <host>:<slot>[,<host>:<slot>...] [-- NAME=VALUE...]
  ```
  Synthetic-only: refuses `PERF_TARGET`, `PERF_HOMESERVER`, `PERF_USERNAME`, `PERF_PASSWORD`, `PERF_ROOM` (and its own `E2E_SNAPSHOT_ROOT`, `E2E_AGENT_STACK_ROOT`, `TMPDIR`).
  Check MacBook power and load first (never run on battery), and run more than 8 `gce` jobs in waves (each matrix job uses its own snapshot root, so `E2E_MAX_CONCURRENT` does not throttle it).
  Benchmarks run the requested commit's slot script; older scripts without exclusive slot claims require isolated runners with idle slots, not shared hosts.
- **`compare.mjs`**: computes per-label, per-metric medians, percent change, and range overlap across run directories:
  ```bash
  node scripts/perf/real-work/compare.mjs --base <dir>... --head <dir>... [--json]
  ```
  Automatically excludes results with `driverExit`, `failed`, or synthetic shortfall (`target > 0` with missing streaming telemetry or `achieved.streaming < 0.8 * target`), logging excluded labels to stderr. Unit tests (`test_driver.py`, `compare.test.mjs`) run in `just script-tests`.

### Bundle size and other perf tools

- **Bundle size (`scripts/perf/bundle-report.mjs`)**:
  CI enforces independent gzip limits on initial JS, entry JS, and initial CSS for both the bare and shipped default-plugin builds.
  Run each block separately from the repository root to reproduce its CI check.

  **Bare build (used for CI smoke specs):**

  ```bash
  MINDROOM_CLIENT_PLUGINS= npx vite build &&
    MINDROOM_CLIENT_PLUGINS= just bundle-report  # dist/ and scripts/perf/bundle-budget.json
  ```

  **Shipped default-plugin build (separate output directory):**

  ```bash
  env -u MINDROOM_CLIENT_PLUGINS bash scripts/build.sh --outDir build/bundled-web &&
    env -u MINDROOM_CLIENT_PLUGINS node scripts/perf/bundle-report.mjs build/bundled-web --budget scripts/perf/bundle-budget-bundled.json
  ```

  The reporter exits `1` if any limit is exceeded and `--json <file>` records exact byte counts.
  Pass `--manifest` to the build for stable source-module chunk names that diff cleanly between builds, or build with `--sourcemap` to enable the reporter's `--sources` attribution (and per-plugin sizes when the reporter receives the same `MINDROOM_CLIENT_PLUGINS` as the build).

- **Large-room seeding (`scripts/perf/seed-large-room.py`)**: seeds `<threads>` roots (default `300`), `<replies>` replies each (default `5`), and `<edits>` edits per reply (default `2`) on a slot and writes the manifest read via `PERF_STRESS_MANIFEST` by `e2e/timeline/perf-large-room-streaming.live.spec.ts` (pass the printed `E2E_USERNAME`/`E2E_PASSWORD` and slot `E2E_HOMESERVER`):
  ```bash
  scripts/e2e-slot.sh <n> python3 scripts/perf/seed-large-room.py /tmp/large-room.json [threads] [replies] [edits]
  ```
- **WebKit insertion probe (`scripts/perf/webkit-insert-probe.mjs`)**: benchmarks and bisects row-insertion and style-invalidation cost without a homeserver. Pair with an HTML snapshot from `PERF_WEBKIT_SNAPSHOT=/tmp/thread.html scripts/e2e-slot.sh <n> --preview npx playwright test e2e/perf/webkit-insert-snapshot.live.spec.ts` (run only against a disposable e2e slot and write the HTML outside the repository, because the saved page includes the sidebar):
  ```bash
  node scripts/perf/webkit-insert-probe.mjs [--page <file>] [--dist dist] [--rows 1000] \
    [--runs 7] [--engines chromium,webkit] [--bisect] [--top 15] [--floor <ms>] [--json <file>]
  ```
  Reads `CHROMIUM_PATH` and `PLAYWRIGHT_WEBKIT_EXECUTABLE` when set.

### Evaluating downloaded history search

Use [the keyword index tests](../src/app/search/recallIndex.test.ts) and [the Recall browser spec](../e2e/search/recall.spec.ts) for deterministic keyword, coverage, exact-reply navigation, and mocked provider checks.
Use [the direct transport tests](../src/app/search/recallServer.test.ts) for hosted response and admission mocks, not as evidence of live provider behavior.
For a separate live evaluation, use a disposable HTTPS deployment with synthetic joined readers who have never posted, including one who joins late.
Follow the [provider configuration](configuration.md#search-downloaded-history) and make separate direct HTTPS runs with an approved real local embedding provider and an explicitly mocked hosted provider that never forwards requests.
Use the local model's configured vector width and literal prefixes, and confirm no unauthorized requests or results.
Keep private content and real hosted credentials out of the run, and record only synthetic IDs, aggregate timings, destinations, request counts, and byte totals.

Start with 66 rooms and 500 threads, then scale to 5,000 titles and at least 25,000 messages with duplicate titles, unrelated distractors, and a short reply buried in an unopened thread.
Check limited coverage before explicit download, then open and highlight the exact reply by keyboard and touch on desktop and phone in Chromium and available WebKit.
Repeat after reload, offline for keywords, and with the embedding provider unavailable.
Compare existing title and server search, Keywords, and Keywords + meaning on the same 20 title paraphrases, 20 reply-only questions, 10 typo titles, and 10 unique exact tokens.
Track coverage and misses alongside recall@3 in All and recall@5 in Messages, separating empty, warm reload, resident, and cold nonresident-block runs.
Use the [palette typing spec](../e2e/perf/palette-typing.spec.ts) for key-to-paint timing only, and measure p50 and p95 from the last key to the correct painted row and from selection to visible focus.
Also record index fill time, throughput, peak worker memory, IndexedDB bytes, and cold-block reads.

The ranking targets are at least 16 of 20 top-three hits in each paraphrase set after coverage, all unique exact hits ranked first, and no regression on title queries.
The ranking benchmark has not been run.
Downloaded-history search is off by default, so select **Keywords** in **Settings > Storage & offline > Search downloaded history** for those benchmark runs.
Require p50 key-to-paint at or below 50 ms and warm direct p95 last-key-to-correct-hit at or below 600 ms including debounce, not just query embedding time.

A shared Linux Chromium benchmark ran five alternating Off/Keywords pairs per viewport with about 25,000 synthetic events in 66 rooms on the same production build.
Key-to-paint p50 was 30/32 ms on desktop and 47/53 ms at phone size with 4× CPU throttling, missing the 50 ms target with Keywords on the phone.
Key-to-paint p95 was 69/112 ms on desktop and 122/148 ms at phone size.
After fill, last-key-to-correct-hit p95 was at most 40 ms on desktop and 120 ms at phone size.
During fill, recent-message p95 was 32 ms on desktop and 71 ms at phone size, both below the 600 ms target.
When the old-reply search started during fill, the median hit time was 10.1 s on desktop and 60.3 s across the four phone runs that found it, with one phone miss.
Median fill took 21.0 s on desktop and 75.2 s at phone size.
Median one-minute host load was 17.1, versus 10.4 in the previous launch run.
An earlier trial that waited until Find anything opened missed the recent-message target at phone size, and indexing still starts at launch on both.
This timing recipe is not an automated performance gate.

## Testing and verification scripts (`scripts/`)

| Script                                                                                          | Purpose                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/e2e-slot.sh` (`just e2e-slot`)                                                         | Run commands in an isolated slot (`0-99`) with dedicated homeserver, app port, optional clean snapshot, preview build, and RTC     |
| `scripts/e2e-suite.sh` (`just e2e-suite`), `e2e-results-tsv.mjs`                                | Run all or selected E2E specs for a commit across slots and aggregate Playwright JSON reports into a TSV                           |
| `scripts/e2e-matrix-up.sh`, `e2e-matrix-down.sh`                                                | Standalone Docker Tuwunel lifecycle (`e2e/docker-compose.matrix.yaml`) with `MINDROOM_TUWUNEL_IMAGE` override                      |
| `scripts/e2e-rtc.sh`                                                                            | Start/stop LiveKit and MatrixRTC auth service per slot (`29200+n`..`29500+n`)                                                      |
| `scripts/agent-stack/stack.py` (`just agent-stack`)                                             | Run a real MindRoom backend (`stub`, `real`, or `live` model) against a slot's homeserver                                          |
| `scripts/push-gate.sh`                                                                          | Pre-push verification gate on a commit archive: build + budget, `tsc`, `strict`, `lint`, `vitest`, secret scan, and 15 smoke specs |
| `scripts/test-e2e-docker-matrix.sh`                                                             | Provision disposable Docker accounts, seed the fixture room, and run Playwright                                                    |
| `scripts/license-check.mjs`, `watch/check_sdk_licenses.py`, `watch/e2e.py`, `reference/seed.py` | License allowlist checks (npm and Watch Rust SDK), Watch simulator E2E runner, and reference screenshot seeder                     |

### Isolated slots (`scripts/e2e-slot.sh`)

```bash
just e2e-slot 3 --preview npx playwright test e2e/threads/pinned-threads.live.spec.ts
just e2e-slot 3 --rtc --preview npx playwright test e2e/calls/calls.spec.ts
just e2e-slot 3 up     # start empty homeserver and leave running
just e2e-slot 3 down   # stop homeserver, agent stack, and call service; delete data
```

- **Ports (`slot 0-99`):** slot `n` (`1-99`) uses homeserver `28100+n` and app `4300+n`; slot `0` is `just hs-up` (`28008` / `4200`).
- **Options (before `<command>`):** `--snapshot[=<rev>]` runs in a clean archive copy (`$E2E_SNAPSHOT_ROOT/slot-<n>`, default `/tmp/mindroom-client-e2e`, implies `--fresh`); `--preview` builds and serves via `vite preview` (implies `--snapshot`; specs importing `/src/` need the dev server); `--fresh` starts an empty homeserver and deletes it on exit; `--rtc` starts/stops `scripts/e2e-rtc.sh` around the homeserver.
- **Concurrency and live-slot contract:** `E2E_MAX_CONCURRENT` (default `6`, `0` disables) caps concurrent runs via `flock` lock files in `$E2E_SNAPSHOT_ROOT/tokens` (`up`, `down`, and `build` take none).
  An ordinary run exclusively claims `/tmp/mindroom-slots/<n>.live.json`, the same path used by `live.py` in `mindroom-ai/dev`, regardless of `E2E_SNAPSHOT_ROOT`.
  `E2E_LIVE_SLOTS_DIR` overrides that directory only for isolated tests and must not be set on shared hosts.
  `up` and `down` are explicit operator commands and bypass claims for `live.py`; do not run them by hand on someone else's slot.
  `scripts/e2e-slot.sh build [<rev>]` prepares the shared commit preview without a slot.
- **Manual recovery:** If a run is killed abruptly or teardown fails, its claim stays and shows the runner PID and command in non-JSON text.
  Check that the runner and its children have exited and confirm which surviving resources belong to the run before stopping them.
  Only remove the claim and the matching `.e2e-<n>.*` file after cleanup, and only if they are still regular files referring to the same inode.

### Multi-slot suite and TSV reports (`scripts/e2e-suite.sh`, `scripts/e2e-results-tsv.mjs`)

```bash
just e2e-suite --rev HEAD --slots 25-30 --out results.tsv [specs...] [-- <playwright options>]
just e2e-suite --resume /tmp/mindroom-client-e2e/suite-<sha>-<ts> --slots 25-28
```

- Runs each spec in its own `e2e-slot --snapshot=<rev>` run, adding `--preview` by default (specs importing `/src/` use the dev server, and `--dev` switches non-plugin specs to the dev server; excludes `e2e/electron/` by default; call specs automatically add `--rtc`). Playwright options default to `--retries 1`.
- Records the 1-minute load average at each spec start via `node:os` `loadavg()` (note: `e2e-suite.sh` and `e2e-slot.sh` require `flock` and Bash 4.4+ for `mapfile -d`, standard on Linux).
- `scripts/e2e-results-tsv.mjs` (`--manifest <manifest.tsv>` or `<report.json>...`) emits columns: `spec`, `passed`, `failed`, `skipped`, `first error`, `flaky`, `seconds`, `server`, `load`, `skipped (no service)`. Skips caused by a missing service, fixture, account, or setting are broken out into `skipped (no service)` rather than `skipped`.

### Homeserver and RTC helpers

- **`scripts/e2e-matrix-up.sh` & `scripts/e2e-matrix-down.sh`**: manage standalone Tuwunel via `e2e/docker-compose.matrix.yaml` (`E2E_MATRIX_COMPOSE_FILE` override), using the default image from `e2e/docker-compose.yaml` (override with `MINDROOM_TUWUNEL_IMAGE`) and waiting on `/_matrix/client/versions`. Use `just hs-up` / `just hs-down` instead for the default `e2e/docker-compose.yaml` workflow (`docker compose up -d --wait` and `down --volumes --remove-orphans`).
- **`scripts/e2e-rtc.sh <slot> up|down|env`**: starts LiveKit (`livekit/livekit-server:latest`) and `e2e/rtc/authorization-service.mjs` on loopback ports `29200+n` (LiveKit signalling), `29300+n` (WebRTC TCP), `29400+n` (WebRTC UDP), and `29500+n` (auth service). `env` prints `E2E_LIVEKIT_SERVICE_URL` and `E2E_LIVEKIT_URL`. Used automatically by `e2e-slot.sh --rtc`.

### MindRoom backend stack (`scripts/agent-stack/stack.py`)

```bash
just agent-stack <slot> up [--model stub|real|live] [--agents N] [--calls SERVICE_URL] \
  [--client-sessions] [--terminals | --computers] [--transcription stub|real] [--checkout DIR] [--ref REV]
just agent-stack <slot> status | usage | down
```

- **Ports (`slot 0-99`):** MindRoom API `29600+n`, stub model `29700+n`, plugin origins `29800+n`, sandbox runner `29900+n` (against slot homeserver `28100+n`, or `28008` on slot `0`).
- **Key flags:** `--model stub|real|live` (default `$E2E_AGENT_MODEL` or `stub`), `--agents N` (stub only, adds `worker1..workerN`, default `0`), `--calls SERVICE_URL` (`--calls-profile realtime|live`), `--client-sessions`, `--terminals` (implies `--client-sessions`; incompatible with `--computers`), `--computers` (`--computer-image`, `--computer-tools`, implies `--client-sessions`), `--transcription stub|real`.
- **Exit codes:** `2` invalid CLI arguments via `argparse` (such as `--terminals --computers`), `3` no MindRoom checkout, `4` no homeserver, `5` missing provider keys, `6` `--terminals` unsupported by backend ref, `1` other errors (such as `--model real --agents 1`).
- **Secret hygiene:** keep `up`/`status` JSON output private in every mode (it includes the tester password and access token). Whenever passing provider keys (`--model real`, `--model live`, `--transcription real`, `--calls`), also set `E2E_AGENT_STACK_ROOT` to a private directory because the backend may persist them in its state.

### Pre-push gate (`scripts/push-gate.sh`)

```bash
scripts/push-gate.sh <checkout> --slot <n> [--rev <commit>] [--base <rev>]
```

Runs all checks in parallel against a clean archive of `--rev` (default `HEAD`, `--base` default `origin/main`; `--slot` accepts a single slot or comma list like `46,47`; auto-enters `nix develop` if Node < 24):

- `build`: slot-free `e2e-slot.sh build <rev>` production build plus `bundle-report.mjs --budget scripts/perf/bundle-budget.json`.
- `tsc` and `strict`: `config/tsconfig.app.json` and `config/tsconfig.strict.json`.
- `lint`: ESLint on changed files in `base...rev` (or full `npm run lint` when `eslint.config.mjs`, `scripts/eslint-shared.mjs`, `scripts/eslint-raw-folds-elements.mjs`, `tsconfig.json`, or `config/tsconfig.strict.json` changed).
- `vitest`: full unit suite with one automatic rerun of failed test files.
- `keys`: scans new git objects in `base..rev` against values in `$PUSH_GATE_KEY_FILE` (default `~/.config/mindroom-chat/llm.env`), printing key names only.
- `e2e`: runs 15 smoke specs via `e2e-suite.sh` after `build` and `vitest` finish. Logs stay in `$PUSH_GATE_ROOT` (default `/tmp/mindroom-client-push-gate`).

### Convenience wrappers and verification pointers

- **`scripts/test-e2e-docker-matrix.sh`**: starts standalone Docker Tuwunel (`e2e-matrix-up.sh`), registers 4 disposable accounts, seeds the fixture room, builds and serves `dist/` on port `28090` by default (`E2E_ENABLE_DEPLOYED_FIXTURE=1`; set `0` to skip), and runs Playwright.
- Run live tests on a fresh throwaway deployment from `~/repos/dev/scripts/live.py up --chat <this checkout>`, never on lab or production (see [AGENTS.md](../AGENTS.md)).
- **`scripts/license-check.mjs`**: checks installed npm packages (including `MINDROOM_CLIENT_PLUGINS` directories) against the SPDX allowlist and named exceptions (`just license-check`).
- **`scripts/watch/check_sdk_licenses.py`**: checks linked Rust crates in a `matrix-rust-sdk` checkout for `aarch64-apple-watchos` (called by `just watch-sdk`).
- **`scripts/watch/e2e.py`**: runs DEBUG Apple Watch app scenarios (`voice`, `approve`, `ask`, `listen`, `resolve`, `long_thread`) in a watchOS simulator on macOS against an agent stack.
- **`scripts/reference/seed.py`**: seeds a disposable slot (`scripts/e2e-slot.sh <n> python3 scripts/reference/seed.py [suffix]`) with the Launch War Room dataset for `docs/design/reference/` and `docs/screenshots/`.
