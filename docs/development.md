# Development

How to run the client from a checkout, the checks every change passes, the end-to-end specs, and the native shells. [`AGENTS.md`](../AGENTS.md) holds the rules for changing code here and describes the `just` recipes; [`architecture.md`](architecture.md) explains the layout.

## Setup

The Nix dev shell provides Node 24, npm, Python 3, `just`, Git, `jq` and, on Linux, Chromium (`CHROMIUM_PATH`); on macOS, set `CHROMIUM_PATH` to a Chromium you installed before running the end-to-end specs. Docker is needed for the test homeserver, and `flock` (part of util-linux on Linux, not shipped with macOS) for slot runs.

```bash
nix develop
just install   # npm ci; applies patches/ with patch-package
just dev       # http://127.0.0.1:4200
```

Without Nix, use Node 24.15+ or 26+ (`package.json` `engines`: `^24.15.0 || >=26`; some unit tests fail on Node 22), Python 3, `just` and Docker, and set `CHROMIUM_PATH` for the end-to-end specs. The publisher unit tests also require `jq` on your `PATH`.

The dev server answers `/config.json` with `config/mindroom.json`, so the sign-in page offers `mindroom.chat` and `matrix.org`. Type any other homeserver into the Server field: a server name is looked up through `/.well-known/matrix/client`, and a URL works too. Plain HTTP is accepted only for localhost and private network addresses.

- **Test homeserver.** `just hs-up` starts a disposable Tuwunel homeserver with open registration at `http://127.0.0.1:28008` (server name `matrix.localhost`) that binds OpenID tokens to the audience they were requested for (`io.mindroom.openid_audience`); `just hs-down` stops it and deletes its data. Following the "latest of everything" policy, CI, `just hs-up`, slot runs, `scripts/e2e-matrix-up.sh` and remote test runners default to `ghcr.io/mindroom-ai/mindroom-tuwunel:latest`. Set `MINDROOM_TUWUNEL_IMAGE` to override it. CI always pulls the published image; to refresh a cached `:latest` locally, run `docker compose -f e2e/docker-compose.yaml pull`.
- **Test backend.** `just agent-stack <slot> up` runs a real MindRoom backend against an end-to-end slot's homeserver, which must already run, with a stub model by default (no model is called). It needs `uv` and a MindRoom Git checkout. The agent specs (`e2e/<domain>/agent-*.spec.ts` that use `e2e/helpers/agentStack.ts`) start it themselves and skip without a checkout. The docstring of `scripts/agent-stack/stack.py` describes its options, ports, environment variables and exit codes, and `e2e/helpers/agentStack.ts` the options of the specs' `test`.
- **Live tests** run on a fresh throwaway deployment, started with `~/repos/dev/scripts/live.py up --chat <this checkout> [--backend <mindroom worktree>]` (mindroom-ai/dev), never on lab or production.

`just --list` shows every recipe; `AGENTS.md` describes them.

## Checks

| Command             | What it does                                                                                                                                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `just check`        | The full local check (CI, `.github/workflows/ci.yml`, runs `typecheck`, `strict`, `lint`, `test`, `license-check`, the production build with the `bundle-report` budget and an e2e smoke test run): `typecheck`, `strict`, `lint`, `test`, `script-tests` and `license-check` |
| `just typecheck`    | `tsc` over the app sources without tests, with the flags of `config/tsconfig.strict.json`; must report 0 errors                                                                                                                                                               |
| `just strict`       | `tsc` with `config/tsconfig.strict.json` over everything, tests and `e2e/` included; must report 0 errors                                                                                                                                                                     |
| `just lint`         | ESLint, with type-aware rules for TypeScript                                                                                                                                                                                                                                  |
| `just test [files]` | Vitest unit tests (next to the code as `*.test.ts(x)`; DOM tests opt in with `// @vitest-environment jsdom`)                                                                                                                                                                  |

## A client plugin in its own repository

A client plugin ([client-plugins.md](client-plugins.md)) can live in a repository of its own and build, typecheck, lint and run its unit tests against a checkout of this app, with no file of the app changed. The plugin's repository holds the checkout at its top as `.mindroom-chat`, a git-ignored link or a submodule, with its dependencies installed (`just install`); the plugin lists the packages the app shares with plugins under `peerDependencies`, which every build, test and config here takes from the app (with `legacy-peer-deps=true` in its `.npmrc`, npm does not install them in the plugin's directory). The configs below resolve their paths from the checkout's directory, so they work wherever the link points.

- **Typecheck.** The plugin's `tsconfig.json` extends `tsconfig.plugin.json`, and its `tsconfig.strict.json` adds `tsconfig.plugin.strict.json`, the flags of the app's `config/tsconfig.strict.json`:

  ```json
  { "extends": "./.mindroom-chat/tsconfig.plugin.json", "include": ["src", "e2e"] }
  ```

  ```json
  { "extends": ["./.mindroom-chat/tsconfig.plugin.strict.json", "./tsconfig.json"] }
  ```

  The base has the app's compiler options, `paths` for `@mindroom/client-sdk/*` (`testing` included), for each package the app shares with plugins, for `vitest`, and for the end-to-end specs `@mindroom/e2e/*` (the app's `e2e/helpers/`) and `@playwright/test`, all to the app's copies, and the app's ambient types (`types` `node`, from the app's `typeRoots`; a plugin with global types of its own sets both). A plugin's own `paths` replace the base's rather than adding to them, so a plugin that maps names of its own, such as the package names of its build module's aliases, repeats the base's entries with `./.mindroom-chat/` before each, the two of `@playwright/test` in their order: TypeScript takes its types from the first, and Playwright, which reads these `paths` as it loads the specs, its module from the second. `.mindroom-chat/node_modules/.bin/tsc -p tsconfig.json` checks the plugin and the app modules the SDK reaches, and `tsc -p tsconfig.strict.json` the same with the strict flags, which the app's own files pass in the app's `just strict`.

- **Lint.** The plugin's `eslint.config.mjs` re-exports `eslint.config.plugin.mjs`, the ESLint 10 flat config with the rules of the app's own code without its layers: logical sides in styles, `PopOut` from the SDK rather than folds, the React, hooks and accessibility rules, and the type-aware rules with the types of the plugin's `tsconfig.strict.json`. One more rule refuses an import that reaches the app's `src/` or `e2e/` by its path rather than through `@mindroom/client-sdk/<subpath>`, or in the plugin's specs `@mindroom/e2e/<helper>`. Files in the plugin's `e2e/` are tests, as the app's own specs are: they may use `any` and launch WebKit only through `@mindroom/e2e/webkit`. Flat config resolves its plugins directly from `.mindroom-chat` without `--resolve-plugins-relative-to` or `--ext`:

  ```js
  export { default } from './.mindroom-chat/eslint.config.plugin.mjs';
  ```

  ```bash
  .mindroom-chat/node_modules/.bin/eslint src
  ```

  Append `e2e` when the plugin has an `e2e/` directory.

- **Unit tests.** From the checkout, `MINDROOM_CLIENT_PLUGINS=<plugin directory> MINDROOM_CLIENT_PLUGIN_TESTS_ONLY=1 npx vitest run` runs the plugin's tests alone, with its build module's hooks, so the names its `resolveId` maps resolve as in the build (`vitest.config.ts`); without `MINDROOM_CLIENT_PLUGIN_TESTS_ONLY` they run with the app's. Tests of the checkout inside the plugin's directory never run as the plugin's.
- **Build.** `MINDROOM_CLIENT_PLUGINS=<plugin directory> just build` in the checkout, or the image's `MINDROOM_CLIENT_PLUGINS` build argument (`docker/Dockerfile`).
- **E2E.** The plugin's specs (`*.spec.ts` in its `e2e/` and the folders below it) run in the checkout's Playwright while `E2E_PLUGIN_DIRS` names the plugin's directory, in a Chromium project named after the directory (`playwright.config.ts`), with the app's global setup and its accounts. They import the app's helpers as `@mindroom/e2e/<helper>`, such as `@mindroom/e2e/matrix` for `e2e/helpers/matrix.ts`, and `@playwright/test` as the app's; a fixture page in the plugin's `e2e/fixtures/` loads at `/e2e-plugins/<directory name>/e2e/fixtures/<page>.html`. Such a page imports the app through `@mindroom/client-sdk/fixtures` (and the other subpaths), never its `src/`: `await bootFixturePage({ id, plugin, appearance: 'dark' })` before it renders gives it the app's styles, theme and translations with the plugin's strings, and `fixtureMindroomServer({ client, apiUrl })` a `MindroomServer` for a signed-in `createClient` client against a live backend ([client-plugins.md](client-plugins.md#fixtures)). From the checkout, with absolute directories:

  ```bash
  E2E_PLUGIN_DIRS=<plugin directory> MINDROOM_CLIENT_PLUGINS=<plugin directory> just e2e-slot 3 --preview npx playwright test --project=<directory name>
  ```

  The run builds the plugin in from a copy in its snapshot, so edits made in the plugin's directory meanwhile never reach it (the copy holds the plugin's directory alone, and a link in it that leads out of it, such as a local package npm installed, still leads where it did), and `E2E_PLUGIN_DIRS=<plugin directory> MINDROOM_CLIENT_PLUGINS=<plugin directory> just e2e-suite` runs the plugin's specs with the app's, each as `e2e-plugins/<directory name>/e2e/<spec>` in a run of its own, with a copy of the plugin's directory as it is when that run starts.

## End-to-end specs

The specs in `e2e/` run in Playwright with the Chromium from `CHROMIUM_PATH`. `e2e/global-setup.ts` lists the environment variables they read. Without `E2E_USERNAME`, it registers its own accounts on the local test homeserver and seeds a fixture room.

```bash
just hs-up
just e2e e2e/account/password-login.spec.ts   # starts the dev server on port 4200 unless one is running
just hs-down
```

Several runs can share a machine through slots. Slot `n` has its own homeserver on port 28100+n and its own app port 4300+n. Slot 0 is the `just hs-up` homeserver (ports 28008 and 4200), so `--snapshot` or `down` on slot 0 deletes that homeserver's data:

```bash
just e2e-slot 3 npx playwright test e2e/account/password-login.spec.ts             # dev server on the working tree
just e2e-slot 3 --snapshot npx playwright test e2e/account/password-login.spec.ts  # dev server on a clean copy of HEAD
just e2e-slot 3 --preview npx playwright test e2e/account/password-login.spec.ts   # production build of HEAD
just e2e-slot 3 --rtc --preview npx playwright test e2e/calls/calls.spec.ts  # with the slot's call service
just e2e-slot 3 down                                                        # stop the slot, delete its data
```

- `--snapshot[=<rev>]` copies a commit (default `HEAD`) to `$E2E_SNAPSHOT_ROOT/slot-<n>` and runs the command there with an empty homeserver, so uncommitted edits never reach the run. `--preview` also builds that commit and serves it with `vite preview`; with `E2E_PLUGIN_DIRS` or `MINDROOM_CLIENT_PLUGINS`, it copies their directories into the snapshot, names the copies in both variables and makes a build of the run's own. Specs that import `/src/` modules need the dev server (`--snapshot` without `--preview`).
- `E2E_MAX_CONCURRENT` (default 6, `0` for no limit) caps how many slot runs go at once, over every shell that uses the same `E2E_SNAPSHOT_ROOT` (default `/tmp/mindroom-client-e2e`).
- `just e2e-suite --slots 25-28 --out results.tsv [specs] [-- <playwright options>]` (uses `node:os` `loadavg()` and requires `flock` and Bash 4.4+, standard on Linux) runs every spec file except `e2e/electron/` (which runs via `just e2e-desktop`), or the given ones, of one commit, each in its own `e2e-slot --snapshot=<rev>` run (adding `--preview` by default; specs importing `/src/` use the dev server, and `--dev` switches non-plugin specs to the dev server), and writes one TSV row per spec (passed, failed, skipped, first error, flaky, seconds, server, load average, and the tests skipped for a missing service, fixture, account or setting, which the summary names). The call specs get their slot's call service. `--rev <rev>` picks another commit, and `--resume <run directory>` finishes an interrupted run. Specs that import `/src/` modules get no production-build coverage. Playwright options default to `--retries 1`.
- `scripts/e2e-rtc.sh <slot> up|down|env` starts LiveKit and a MatrixRTC authorization service for the call specs; `e2e-slot --rtc` starts it before the slot's homeserver, which announces it, and stops it after the command.

[`perf-and-testing.md`](perf-and-testing.md) documents all performance scripts (`scripts/perf/`, including the real-activity replay harness) and the testing and verification scripts under `scripts/`.

The [Agent Contract workflow](../.github/workflows/agent-contract.yml) compares the shared fixtures and runs Chat against a stub-model MindRoom backend. Pair a Chat PR with a backend PR using `Depends-On: mindroom-ai/mindroom#<pr>` in the Chat PR body, or `Depends-On: mindroom-ai/mindroom-chat#<pr>` in the calling backend PR body. The latter checks out the Chat PR's code while still using the workflow definition from `@main`. The [Tuwunel Contract workflow](../.github/workflows/tuwunel-contract.yml) accepts both dependencies in the calling PR body, runs against the caller's Tuwunel binary artifact, and can also be dispatched against a Compose image. Explicit `chat_ref` and `mindroom_ref` inputs override PR dependencies.

## Native shells

`capacitor.config.ts` (app ID `chat.mindroom.app`; Android's `android/app/build.gradle` uses `com.mindroom_ai.app`) points both shells at `dist/`.

- **iOS** (macOS with Xcode and CocoaPods): `npm run build:ios` builds with the bundled client plugins as `just build` does (`scripts/build.sh`) and writes `dist/config.json` from `config/mindroom.json` with `config/mindroom.ios.json` merged over it (set `MINDROOM_COMPUTER_API_URL` to pin the computer API). Then `just watch-sdk --fetch` (Xcode resolves the watch app's SDK package before `pod install`), `npx cap sync ios`, and open `ios/App/App.xcworkspace` in Xcode. Xcode Cloud runs `ios/App/ci_scripts/`, which version the app from the release tags; `ios/App/fastlane/screenshots/README.md` covers App Store screenshots.
- **Quick Capture** (macOS and Linux desktop): Control+Option+Space on macOS or Ctrl+Alt+Space on Linux, from any app, opens `/quick-capture/` in a floating Electron window (`electron/main/quickCapture.ts`, `src/app/native/nativeQuickCapture.ts`); the Window menu has it too. Screenshots require macOS 14 or newer, Screen Recording permission, and the Swift ScreenCaptureKit helper. The widget runs no Matrix client: the main window's app serves it over a `BroadcastChannel` (`QuickCaptureHost`), so it says "MindRoom is not open" without one. In a browser the page works in a tab beside a signed-in app tab, which is how `e2e/quick-capture/quick-capture.spec.ts` drives it.

  Mac releases bundle the helper. `npm run build:desktop` rebuilds it when stale, but only if it already exists. For a clean checkout, use an Xcode SDK with macOS 14 APIs. After `npm run build:desktop` and before launching the app, run this from the repository root:

  ```bash
  bash scripts/build-macos-swift-helper.sh build/electron/mindroom-screenshot-helper electron/native/helper.swift
  ```

- **Apple Watch** (`ios/Watch/`, a native SwiftUI app the iPhone app embeds; watchOS 27 or newer, arm64 only: the SDK has no arm64_32 build, and App Store Connect takes a watch app without one only when watchOS 27 is its minimum, which `npm run appstore:preflight` checks): it links matrix-rust-sdk, which `just watch-sdk` builds on a Mac with rustup into `ios/Watch/MatrixRustSDK/` (git-ignored) from the tag in `ios/Watch/sdk/version` with `ios/Watch/sdk/matrix-rust-sdk.patch` applied, and checks the linked crates' licenses (`scripts/watch/check_sdk_licenses.py`); `just watch-sdk --fetch` downloads the published build instead, as Xcode Cloud does. `scripts/watch/size-check.sh <app>` keeps a built watch app under 70 MB (Apple's limit is 75 MB). MindRoom's event formats live in the pure Swift package `ios/Watch/MindRoomWatchKit` (`just watch-kit-test`). The targets were added by `scripts/watch/add-watch-targets.rb` and read their sources from synchronized folders, so new files need no project edit. The iPhone app signs the watch in (Settings, Apple Watch: a login token over WatchConnectivity, `MindRoomWatchPlugin`) and cross-signs its device. `scripts/watch/e2e.py` runs a DEBUG build in a watchOS simulator against an agent stack (`just agent-stack <n> up`; tunnel its homeserver to the Mac's 127.0.0.1 when the stack runs elsewhere): a voice message, an approval, a question, a voice answer that plays and a resolve, checked on the homeserver and in the app's log (options: its docstring). A watch gives an app no sockets, which the SDK's HTTP client needs, so the app sends the SDK's requests with URLSession (`URLSessionTransport`, the patch's `HttpTransport`; Apple TN3135). The simulator allows sockets, so a DEBUG build gives the SDK a proxy nothing listens on: a request that goes around URLSession fails there as it would on a watch. The simulator needs an ad-hoc signed build (`CODE_SIGN_IDENTITY=-`) for the Keychain, and one with an older watchOS a build with `WATCHOS_DEPLOYMENT_TARGET=26.0` on the `xcodebuild` command.
- **Mac control HUD:** During an authorized action the floating Stop button and ⌘⇧Esc remain available, including while the HUD says “Paused: you have control”. With a compatible Desktop Helper, guidance marks are click-through. Hover a mark and click × to dismiss it, or let it expire. A confirmation hides the marks and shows the action beside its target. Only a physical click on Approve accepts it. Cancel, Escape and timeout never approve. These native panels do not grant access or replace Matrix approvals. The desktop shell builds both HUDs automatically; run the windowless overlay tests with `swiftc -DOVERLAY_HUD_TEST electron/native/overlay_hud{,_test}.swift -o "$TMPDIR/overlay_hud_test" && "$TMPDIR/overlay_hud_test"` on macOS.

  If the helper connection breaks during control, the marks and live actions stop immediately. The control HUD says “Stopping control…” until that helper exits. Press Stop or ⌘⇧Esc to shorten the wait. Chat still gives the helper a brief chance to release held input and restore the clipboard before sending a termination signal. This does not stop an independent screen share or the voice call.

- **Mac helper compatibility:** Building the Swift HUDs and capture picker does not update Computer Access.
  Packaged Chat uses the signed Apple Silicon Desktop Helper pinned in `scripts/desktop-helper-pin.json`.
  The `v2026.12.455` pin predates native guidance and live actions.
  Guidance requires protocol 2 with `overlay_v1`; live actions also require `live_desktop_v1`, a paired controller with an active grant and a physical confirmation.
  Older helpers keep their existing features.
  [Protected sharing](configuration.md#share-your-screen-with-a-voice-agent) is a separate opt-in on macOS 15.2 or newer and targets the pinned agent device over Olm.
  Still assistance keeps `io.mindroom.screen_share.v1` for Start and Stop and `io.mindroom.screen_share_ack.v1` for the acknowledgement.
  Native viewing uses `io.mindroom.screen_share.v2` for Start and Stop with `v: 2` and `mode: openai_live_video`.
  In both versions, only Start and Stop for unencrypted media add `media_e2ee: false`.
  The positive `io.mindroom.screen_share_ready.v2` reply lets the Mac begin capture, while `io.mindroom.screen_share_ack.v2` acknowledges the first admitted sample or rejects the share.
  The v2 replies carry the same fields as each other and neither carries `media_e2ee`.
  Camera sharing also requires `io.mindroom.native_camera: true` in the agent device's call membership.
  For camera, v2 Start, Stop, Ready and ACK include `source: 'camera'`; screen sharing omits `source`.
  The generated camera track stays blank until Chat verifies the agent device's Ready reply.
  Both modes publish a generated video-only track in the existing MatrixRTC call and stop if the agent does not confirm a sample within 15 seconds of selection.
  Capture is limited to 1280 pixels on the longest side, polls at up to 4 Hz, and resends an unchanged picture about once a second when the caller is quiet.
  Chat requests H.264 without a backup codec or simulcast, with a 1.5 Mbps bitrate ceiling and a 5 fps encoding cap.
  WebRTC negotiates the actual encoder, bitrate and keyframe cadence.
  The separate paired Desktop Helper protocol and per-action authority are unchanged.

  For source development, pair an unpackaged Chat build with the matching MindRoom checkout. Point `MINDROOM_DESKTOP_HELPER_BIN` at an executable wrapper that forwards the supplied arguments, for example `exec /absolute/path/to/mindroom/.venv/bin/python -m mindroom.desktop.native_entry "$@"` in a shell script. Use a disposable profile and a backend environment with the desktop-helper dependencies. Chat defaults the override's config, storage and helper home to `desktop-bridge-test/` under its user data directory. Packaged builds ignore this override. The `MINDROOM_DESKTOP_TEST=1` mode deliberately disables native capture and overlays; `electron/main/primaryServices.copilot.test.ts` exercises both routes with synthetic child processes and no OS permissions.

- **Desktop (Electron)** (`electron/`, macOS and Linux): `npm run build:desktop` (or `just build-desktop`) builds the bundled web app via `npm run build:ios` and compiles `electron/main/index.ts` and `electron/preload.ts` into `build/electron/` with esbuild. Run `npm run build:desktop` first; `npm run desktop` (`just desktop`) launches the prebuilt shell against `dist/` without recompiling, serving the bundle on `capacitor://localhost` with a hidden title bar on macOS, a native window frame with an auto-hiding menu bar on Linux, navigation/popup guards and persistent storage. `just e2e-desktop` (`npm run e2e:desktop`) runs the Playwright Electron specs (`playwright.electron.config.ts`, `e2e/electron/`); unfiltered runs include `@homeserver` specs that require a running homeserver (`E2E_HOMESERVER_URL`, default `http://127.0.0.1:28008`) plus `E2E_LAN_HOMESERVER_URL` (`e2e/electron/shell.spec.ts`), so pass `--grep-invert @homeserver` (`just e2e-desktop --grep-invert @homeserver` or `npm run e2e:desktop -- --grep-invert @homeserver`) to run without them.
- **Android**: `npm run build:android` builds with the bundled client plugins (`scripts/build.sh`) and merges `config/mindroom.ios.json` into `dist/config.json`, then `npx cap sync android`, then build `android/` with Android Studio or Gradle. For push, see [Push notifications (Android app)](configuration.md#push-notifications-android-app).

[`ios-release.md`](ios-release.md) covers releases and the App Store app.

### Manual QA: macOS smart paste

On a spare Mac with a disposable clipboard, open a room or thread reply composer in a local Electron test instance, not Home or the browser. Use Markdown mode (the default). Start with an empty draft before every paste: undo the previous paste or select all in the composer and delete without copying.

1. Copy `echo paste-probe` in a terminal, switch directly to the composer, and paste. Repeat the copy and switch, wait before pasting, then paste once more without copying again. Each paste should insert inline code.
2. Copy two terminal lines with indentation (for example, `if true; then` followed by `  echo paste-probe`). Switch back and paste. Expect a fenced code block that preserves indentation.
3. Copy `echo paste-probe` from TextEdit, switch back, and paste. Expect plain text.

### Desktop IndexedDB storage

Desktop profiles use Chromium’s SQLite IndexedDB, which holds local data including encryption keys.
Existing LevelDB profiles migrate before the main window opens, only if MindRoom can record the profile owner and has enough free disk for migration and a full safety copy.
On Linux the safety copy requires filesystem reflinks, while on macOS the system copy can fall back to copying the files normally.
Startup restores any published `indexeddb-safety-copy`, even if SQLite appears complete.
A successful move syncs SQLite to disk before atomically retiring the copy. Failed attempts stay on LevelDB until the next app version.
Startup shows a native error if it cannot recover a published copy or if the previous default profile owner is still closing after 15 seconds.
Do not set `IdbSqliteOnDiskRollout` manually while a safety copy exists; remove the override and restart to let the app recover it.
Never downgrade below Electron 46 after this feature ships: older Chromium deletes SQLite IndexedDB data.

## README screenshots

The images in `docs/screenshots/` show the reference seed (`scripts/reference/seed.py`, the Launch War Room) in this client, signed in as Priya Raman with no stored settings besides the theme: 1440x900 at device scale 1 for the desktop, and 390x844 at device scale 3 for the phone, whose images are then scaled to half size. To retake them, start a fresh slot and register a throwaway account first (a fresh homeserver makes its first account the admin, which cannot leave the admin room), then seed it with an underscore suffix so the agent accounts are named like MindRoom's (`scripts/e2e-slot.sh <n> python3 scripts/reference/seed.py _demo`, with `E2E_SEED_AGENT_AVATARS` and `E2E_SEED_PEOPLE_AVATARS` naming the avatar folders that `seed.py` describes), and capture each view with Playwright.
