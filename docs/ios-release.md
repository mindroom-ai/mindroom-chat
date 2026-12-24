# Releases and the iOS app

This page covers the calendar versions this repository releases under, how a release is cut by hand or after CI, how Xcode Cloud builds the iOS app from this repository, the Mac DMG every release carries, and the steps that move the App Store app (MindRoom AI, `chat.mindroom.app`) from the legacy MindRoom Chat repository (`mindroom-ai/mindroom-chat-legacy`) to this one.

In short:

- A release is a tag `vYYYY.M.N` on a commit of `main`. `just release` cuts one by hand; `.github/workflows/release.yml` cuts one after every green push to `main` while `package.json` says `"autoRelease": true`, as it does. Every release also publishes the container image `ghcr.io/mindroom-ai/mindroom-chat:YYYY.M.N` ([`deployment.md`](deployment.md#container-image)) and a signed Mac DMG for Homebrew ([Mac DMG](#mac-dmg)).
- Xcode Cloud archives take their App Store version from the release tag. The build number is Xcode Cloud's own counter.
- Every `YYYY.M.N` sorts above the `4.12.x` versions of the legacy MindRoom Chat builds, so with the same app record and bundle identifier, installed apps update in place.

## Calendar versions

A release tag is `vYYYY.M.N`: the year and month (UTC) it was cut in, and `N`, which counts that month's releases from 0. The first release of November 2026 is `v2026.11.0`, the next `v2026.11.1`, and the first one in December `v2026.12.0`. Months have no leading zero, and neither has `N`. The MindRoom backend tags its releases the same way.

`scripts/calver.mjs` is the only code that reads these tags:

| Command                                              | What it does                                                                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node scripts/calver.mjs next`                       | prints the tag the next release gets, from the tags of the checkout (fetch them first: `git fetch --tags https://github.com/mindroom-ai/mindroom-chat.git`)                     |
| `node scripts/calver.mjs latest`                     | prints the newest release tag of the checkout; the Image workflow points the container image's `latest` only at that release ([`deployment.md`](deployment.md#container-image)) |
| `just release [<commit>] [--dry-run] [--yes]`        | `scripts/calver.mjs release`: cuts a release by hand (below)                                                                                                                    |
| `node scripts/calver.mjs auto <commit> --main <ref>` | what the Release workflow runs (below)                                                                                                                                          |

The next version is `N + 1` in the month of the newest release tag, or `N = 0` of the current month once that month is later. A clock that is behind the newest tag still gives a higher version. Tags of any other form (`v0.1.0`, `v4.12.6-mindroom.180`, `nightly`) do not count.

Where the version shows:

- **Settings > About** and **`version.json`** (`release`) show what `git describe` says about the release tags: `v2026.11.3` for a release, `v2026.11.3-4-g1a2b3c4` four commits after it (`scripts/build-version.mjs`). A build without a release tag in reach, such as one from `git archive` or a shallow clone, shows `v<package.json version>` unless `MINDROOM_RELEASE_VERSION` names the release. A deployment that builds from `git archive` passes it: `MINDROOM_RELEASE_VERSION="$(git -C <checkout> describe --tags --match 'v[0-9][0-9][0-9][0-9].[0-9]*.[0-9]*' --abbrev=7 <commit>)"`, after `git fetch --tags`.
- **The iOS app** shows the App Store version (`CFBundleShortVersionString`), and its About page the same with a `v` in front.
- `package.json`'s `version` is not a release version and does not change with releases.

## Cutting a release by hand

```bash
just release --dry-run          # what the next release of GitHub main would be, and its notes
just release                    # the same, then asks before it creates anything
just release <commit>           # a commit of main other than its tip
```

The recipe fetches GitHub's tags and `main` first. It refuses a commit that is not on `main`, and does nothing for a commit that already has a release tag or that does not contain the newest release. It then shows the tag, the commit and the release notes, and asks. `gh release create` makes the GitHub release and with it the tag (a lightweight tag at the commit), so it needs `gh` signed in with write access to the repository.

The notes list the commits since the previous release, newest first, up to 200, with a link to the full comparison. A `@name` in a commit subject is put in a code span, so a release notifies nobody. The first release only counts its commits.

## Automatic releases

`.github/workflows/release.yml` runs after the CI workflow completes for a push to `main`. When CI passed, it checks out that commit with every tag and runs `node scripts/calver.mjs auto <commit> --main origin/main`, which reads the top-level `autoRelease` of `package.json` at that commit:

- `"autoRelease": true` (as it is): the job cuts the release as `just release --yes` would, with the job's `GITHUB_TOKEN` (`contents: write`), and hands its tag to the `image` job, which publishes the release's container image (`.github/workflows/image.yml`, [`deployment.md`](deployment.md#container-image)), and to the `macos` job (`.github/workflows/desktop.yml`), which attaches the desktop apps ([Mac DMG](#mac-dmg) and [Linux packages](#linux-packages)).
- `"autoRelease": false`: the job logs `Automatic releases are off: package.json has "autoRelease": false. Nothing to do.` and succeeds.

A push whose CI failed, or was cancelled by a newer push, gets no release; the next green push releases its commits too. Runs never overlap, and a run whose commit no longer contains the newest release (one that lost a race) does nothing. Pushes that change only `docs/design/` do not run CI, so they release nothing either.

Releases follow every green push rather than a daily batch: a burst of pushes still makes one release at a time (a waiting run gives way to the newest), a deployment can take a fix as soon as CI passes, and Xcode Cloud builds move to a new version with each release instead of sharing one for a day, which App Store review may close for uploads once it approves a build of it.

To switch automatic releases off, set the top-level boolean in `package.json` to false and push it to `main`:

```json
  "autoRelease": false,
```

To switch them on again, push `true`; the commit that flips it is the first one released once its CI passes.

Tags that the workflow creates with `GITHUB_TOKEN` start no other GitHub workflow (GitHub's rule against loops). Xcode Cloud is not a GitHub workflow; it learns about pushes and tags from its GitHub app.

## Xcode Cloud builds

Xcode Cloud runs the scripts in `ios/App/ci_scripts/`, beside `ios/App/App.xcworkspace`, which a workflow builds with the shared scheme `App` (`ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme`; Xcode Cloud sees only shared schemes):

1. `ci_post_clone.sh` installs Node and CocoaPods with Homebrew when they are missing, then `npm ci`.
2. `ci_pre_xcodebuild.sh` fetches the tags, asks `scripts/ios-ci-version.mjs` for the versions, writes them into the App target (`MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`), builds the web app with `MINDROOM_RELEASE_VERSION=v<marketing version>` (`npm run build:ios`), runs `npx cap sync ios` (which runs `pod install`) and the App Store preflight.

| Build                                          | `MARKETING_VERSION`                                           | `CURRENT_PROJECT_VERSION` |
| ---------------------------------------------- | ------------------------------------------------------------- | ------------------------- |
| started by a release tag (`CI_TAG=v2026.11.3`) | `2026.11.3`                                                   | `CI_BUILD_NUMBER`         |
| with a release tag on HEAD and no `CI_TAG`     | that tag's version                                            | `CI_BUILD_NUMBER`         |
| started by a tag that is not `vYYYY.M.N`       | the build fails                                               |                           |
| archive of an untagged commit                  | fails: `An Xcode Cloud archive needs a release tag vYYYY.M.N` |                           |
| non-archive of an untagged commit              | the next release's version, `2026.11.4` after `v2026.11.3`    | `CI_BUILD_NUMBER`         |

Set the archive workflow's start condition to **Tag Changes**, **Tags beginning with v2**. TestFlight gets one build per release, after the tag exists. An untagged archive fails before writing to the project rather than guessing a version a queued release could take. `IOS_MARKETING_VERSION` (or `APP_STORE_MARKETING_VERSION`) and `IOS_BUILD_NUMBER` are deliberate workflow overrides. The build log names each source, for example `Resolved iOS marketing version from tag:v2026.11.3`.

Before archives required a release tag, this was checked on macbook-m5 (Xcode 27.2, iOS 27.2 SDK, Node 26) on 2026-11-05, without Apple credentials, in a scratch clone with the test tags `v2026.10.4` and `v2026.11.1`: both scripts ran with `CI=TRUE CI_BUILD_NUMBER=9001`; `xcodebuild -showBuildSettings` for scheme `App` reported `MARKETING_VERSION = 2026.11.2`, `CURRENT_PROJECT_VERSION = 9001`, `PRODUCT_BUNDLE_IDENTIFIER = chat.mindroom.app` and `DEVELOPMENT_TEAM = DNA6966LGZ`; an unsigned `xcodebuild build` and `xcodebuild archive` for `generic/platform=iOS` (`CODE_SIGNING_ALLOWED=NO`) succeeded, and the archived app's `Info.plist` said `2026.11.2 (9001)` and its `version.json` `"release":"v2026.11.2"`. Signing, export and the upload to App Store Connect run only in Xcode Cloud and were not tried.

## Mac DMG

`.github/workflows/desktop.yml` (job `release`) builds the Electron Mac app (`MindRoom Chat.app`, bundle identifier `chat.mindroom.app`, team `DNA6966LGZ`) for every stable release: `release.yml` calls it after an automatic release, `release: published` starts it for a release cut by hand (prereleases, such as the watch SDK builds, get none), and `workflow_dispatch` backfills a release that is missing its Mac and/or Linux apps (using the optional `platform` input: `all`, `mac`, or `linux`).

It runs `scripts/build-desktop-app.sh --sign` on a Blacksmith macOS 26 runner with `MARKETING_VERSION` set to `YYYY.M.N`. Packaging is configured in `electron/builder.config.cjs`: the bundled web app and Electron main/preload bundles live inside `app.asar`, Electron fuses are flipped before signing, hardened runtime is enabled with `electron/entitlements.mac.plist` and `electron/entitlements.helper.plist` (JIT, microphone, camera; no restricted entitlements and no provisioning profile), no URL scheme (`CFBundleURLTypes`) is registered, and the universal DMG uses the background from `scripts/macos-dmg/background.png`. `electron-builder` signs, notarizes, and staples the universal, `arm64`, and `x64` apps before packing `MindRoom-Chat.dmg`, `MindRoom-Chat-arm64-mac.zip`, and `MindRoom-Chat-x64-mac.zip` (with ZIP `.blockmap` files). `scripts/build-desktop-app.sh --sign` then signs, notarizes, and staples `MindRoom-Chat.dmg`, runs fail-closed checks on the DMG and on the `MindRoom Chat.app` unpacked from each ZIP (`codesign --verify --deep --strict`, Developer ID Application authority for team `DNA6966LGZ`, hardened runtime on each app, `xcrun stapler validate`, `spctl --assess --type open --context context:primary-signature` on the DMG, and `spctl --assess --type execute` on each unpacked `.app`), and generates `latest-mac.yml` via `scripts/desktop-latest-yml.mjs` with absolute `download/v<version>/` URLs. Any missing credential or verification failure stops the job before anything is uploaded.

The job attaches `MindRoom-Chat.dmg`, `MindRoom-Chat-arm64-mac.zip`, `MindRoom-Chat-x64-mac.zip`, their `.blockmap` files, and `latest-mac.yml` to the release without `--clobber`, so published release assets are never replaced. It refuses drafts, prereleases, and any release that already carries partial or existing Mac app artifacts (except `workflow_dispatch` backfills where all six Mac assets are already uploaded, which skip cleanly with `skipped=true` so `feed` does not run). After `release` succeeds, the `feed` job (`ubuntu-24.04`, concurrency group `mac-desktop-feed` with `queue: max`) runs `scripts/macos-publish-appcast.sh --desktop "$RELEASE_TAG"` to update the `mac-feed` prerelease's `latest-mac.yml` and, when the feed published and that release is still the newest, sends `mindroom-chat-release` to `mindroom-ai/homebrew-tap` pointing the cask `mindroom-ai/tap/mindroom-chat` at `MindRoom-Chat.dmg`. Pull requests run the offline Electron e2e suites on Blacksmith macOS 26 (`e2e`, GitHub's `macos-26` for forks) and `ubuntu-24.04` (`e2e-linux`, including Linux x64 packaging verification) in `desktop.yml` and publish nothing.

The job needs these repository secrets: `MACOS_CODESIGN_CERTIFICATE_BASE64` and `MACOS_CODESIGN_CERTIFICATE_PASSWORD` (the Developer ID Application certificate of team `DNA6966LGZ` as a base64 `.p12`), `MACOS_KEYCHAIN_PASSWORD` (for the runner's temporary keychain), `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` (for `notarytool`), and `RELEASE_BOT_PRIVATE_KEY` with the variable `RELEASE_BOT_APP_ID` (for dispatching to the Homebrew tap). No provisioning profile is required.

## Linux packages

`.github/workflows/desktop.yml` also publishes Linux packages (`AppImage` and `.deb` for `x64` and `arm64`) on an independent track (`build-linux` -> `release-linux` -> `feed-linux`) so macOS and Linux releases never block each other, and `workflow_dispatch` with `platform: linux` (or `platform: all`, which skips any platform whose six assets are already uploaded) can backfill a release that already has macOS assets. Note that `workflow_dispatch` Linux backfills apply only to release tags that include Linux support, and `.deb` is recommended on Ubuntu 24.04+ for AppArmor-backed sandboxing while AppImages embed their blockmaps for `electron-updater` differential updates.

`build-linux` runs `scripts/build-linux-desktop.sh --arch <x64|arm64>` natively on `ubuntu-24.04` (`x64`) and `ubuntu-24.04-arm` (`arm64`) with `MARKETING_VERSION` set to `YYYY.M.N` and `MINDROOM_LINUX_REQUIRE_SMOKE=1`. It builds `MindRoom-Chat-x86_64.AppImage`, `MindRoom-Chat-amd64.deb`, `MindRoom-Chat-arm64.AppImage`, and `MindRoom-Chat-arm64.deb` via `electron/builder.config.cjs`, verifies the embedded AppImage blockmap trailer at EOF, verifies `.deb` metadata and contents (`StartupWMClass=mindroom-chat`, `resources/package-type` = `deb`, `resources/apparmor-profile`, no macOS binaries), verifies the extracted AppImage (`mindroom-chat.desktop` with `StartupWMClass=mindroom-chat`, `Name=MindRoom Chat`, and no `--no-sandbox`; `resources/app-update.yml` points to `linux-feed`, no `resources/package-type`, no macOS binaries), and smoke-launches the extracted binary under `xvfb-run`. `scripts/desktop-latest-yml.mjs --platform linux` then writes `latest-linux.yml` (`x64`) and `latest-linux-arm64.yml` (`arm64`) with absolute `download/v<version>/` URLs and the embedded `blockMapSize`. `release-linux` checks that the release is published with zero existing Linux assets (skipping cleanly on `workflow_dispatch` if all six Linux assets are already uploaded) and attaches all six Linux assets in one `gh release upload` call without `--clobber`.

**Ubuntu 24.04+ and AppArmor.** Ubuntu 24.04+ restricts unprivileged user namespaces via AppArmor. The `.deb` package bundles `resources/apparmor-profile` and installs the AppArmor profile automatically, so `.deb` installs run with Chromium sandboxing enabled out of the box. AppImage installs on Ubuntu 24.04+ do not install a system AppArmor profile; prefer the `.deb` package on Ubuntu/Debian or configure a local AppArmor profile for the AppImage path instead of disabling sandboxing. Packaged AppImages fail closed rather than running silently with `--no-sandbox`, directing restricted-userns systems (such as stock Ubuntu 24.04+) to install the `.deb` package.

## Updates

**Electron updater.** Packaged Electron builds update themselves with `electron-updater` (pinned in `package.json`, bundled into `build/electron/main.cjs`), reading `https://github.com/mindroom-ai/mindroom-chat/releases/download/mac-feed/latest-mac.yml` on macOS and `https://github.com/mindroom-ai/mindroom-chat/releases/download/linux-feed/latest-linux.yml` (`x64`) or `latest-linux-arm64.yml` (`arm64`) on Linux AppImage (`electron/builder.config.cjs` `mac.publish` and `linux.publish` with `provider: 'generic'` and `useMultipleRangeRequest: false`). Unpackaged dev and e2e runs and Linux `.deb` installs never start the updater and do not expose `window.mindroomDesktop.update` (`isUpdaterSupported` in `electron/main/updater.ts` requires `APPIMAGE` and refuses when `resources/package-type` exists, so `.deb` installs never invoke `DebUpdater` / `sudo dpkg -i`; update `.deb` installs by installing a newer `.deb`). Where enabled, only the Default profile checks for updates and downloads the matching macOS ZIP (using its `.blockmap` sidecar) or Linux AppImage (using its embedded blockmap and `blockMapSize`) for differential updates, and stages it. Within a minute `src/app/native/nativeUpdate.ts` surfaces the staged version through the in-app update card, and the application menu (**MindRoom** on macOS, **Help** on Linux) switches from **Check for Updates...** to **Restart to Update**; on Restart to Update, MindRoom closes other profiles before calling `quitAndInstall()`. If a profile omitted by a restored registry is still running, quit it manually first. AppImage install-on-quit is deferred while another profile is still running so that the old launcher path remains available to it.

**Electron update feeds (`mac-feed` and `linux-feed`).** `.github/workflows/desktop.yml` runs two serialized publisher jobs:

- `feed` (`needs: release`, `concurrency: { group: mac-desktop-feed, queue: max }`) runs `scripts/macos-publish-appcast.sh --desktop "$RELEASE_TAG"`, verifying all six macOS assets (`MindRoom-Chat.dmg`, both ZIPs, both `.blockmap` files, and `latest-mac.yml`) and advancing `mac-feed/latest-mac.yml` monotonically before dispatching `mindroom-ai/homebrew-tap` when the release is the newest.
- `feed-linux` (`needs: release-linux`, `concurrency: { group: linux-desktop-feed, queue: max }`) runs `scripts/macos-publish-appcast.sh --linux "$RELEASE_TAG"`, verifying all six Linux assets (both AppImages, both `.deb` packages, `latest-linux.yml`, and `latest-linux-arm64.yml`, including positive integer `blockMapSize`) and advancing `linux-feed/latest-linux.yml` and `linux-feed/latest-linux-arm64.yml` monotonically (re-running a failed feed job repairs publication without rebuilding).

Release assets themselves are immutable and `desktop.yml` never uses `--clobber` on release tags: if `release` or `release-linux` fails partway through uploading assets, keep completed assets and cut a new tag rather than replacing published files; if `feed` uploaded `latest-mac.yml` and only the Homebrew tap dispatch failed (or a re-run saw unchanged feed bytes and skipped dispatch), run the tap's **Update MindRoom Chat cask** workflow manually.

**Stopping a rollout.** If a bad release has already shipped to `mac-feed` and/or `linux-feed`, stop further updates in this order:

1. Upload a `PAUSED` marker asset to each affected feed so no queued or new publisher job advances it (or dispatches the Homebrew tap for macOS):
   `printf 'paused\n' > PAUSED`
   `gh release upload mac-feed PAUSED --clobber --repo mindroom-ai/mindroom-chat`
   `gh release upload linux-feed PAUSED --clobber --repo mindroom-ai/mindroom-chat`
2. Wait until no publisher job is running (`mac-desktop-feed` and/or `linux-desktop-feed`), then download the last known-good manifest(s) and upload them with `--clobber`:
   - macOS:
     `gh release download <last-good-tag> --pattern latest-mac.yml --repo mindroom-ai/mindroom-chat`
     `gh release upload mac-feed latest-mac.yml --clobber --repo mindroom-ai/mindroom-chat`
   - Linux:
     `gh release download <last-good-tag> --pattern latest-linux.yml --pattern latest-linux-arm64.yml --repo mindroom-ai/mindroom-chat`
     `gh release upload linux-feed latest-linux.yml latest-linux-arm64.yml --clobber --repo mindroom-ai/mindroom-chat`
3. For macOS, revert the Homebrew tap cask commit in `mindroom-ai/homebrew-tap` so `brew install/upgrade --cask mindroom-chat` serves the last good DMG.
4. Mark the bad GitHub release as a prerelease (`gh release edit <bad-tag> --prerelease --repo mindroom-ai/mindroom-chat`) so `src/app/native/macApp.ts` stops offering it on the download page.
5. Once a fixed release is ready, delete the `PAUSED` asset from each paused feed (`gh release delete-asset mac-feed PAUSED --yes --repo mindroom-ai/mindroom-chat` and/or `gh release delete-asset linux-feed PAUSED --yes --repo mindroom-ai/mindroom-chat`), then re-run `feed` and/or `feed-linux` for any release whose feed publication was skipped while paused.

## Android

`.github/workflows/android.yml` builds and publishes the Android app (`com.mindroom_ai.app`):

- **`build-debug`** runs on pull requests and pushes to `main` that touch Android/Capacitor/build inputs, and on manual `workflow_dispatch` runs with an empty `tag`.
  Pushes warm the trusted `main` Gradle cache; pull requests use it read-only.
  It runs `npm run build:android`, `npx cap sync android`, and `./gradlew --no-daemon testDebugUnitTest assembleDebug`, verifies the built APK declares `com.mindroom_ai.app` via `aapt2 dump badging`, and uploads `mindroom-chat-android-debug-apk`.
- **`release`** runs via `workflow_call` (from `release.yml`) or manual `workflow_dispatch` with a published release tag `vYYYY.M.N` and track (`internal`, `alpha`, `beta`, or `production`).
  It checks Google Play for the release `versionCode` first.
  If the bundle is already uploaded, it promotes that bundle to the requested track without rebuilding or re-uploading it, or skips promotion if the release is already published there.
  If the bundle is missing, manual runs on any track and automatic `internal` runs build and sign `app-release.aab`, verify the signature via `jarsigner -verify`, upload the AAB artifact, and publish to Google Play.

Set the repository variable `ANDROID_PLAY_PUBLISH=true` to enable automatic Google Play publishing from `release.yml`.
For each automatic GitHub release, the `android` job publishes to `internal`, and only after it succeeds does `android-production` promote the same signed bundle to `production` using the same tag.
If Play does not have that bundle, automatic production fails without building or uploading a replacement.
Production is submitted as a full rollout (`completed`), subject to Google Play review and any managed publishing settings.
Set `ANDROID_PLAY_PUBLISH` to `false` or remove it to disable both automatic Play jobs without disabling manual dispatch.

Publishing requires `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` with access to the requested track.
For production, grant the service account the Play Console permission **Release to production, exclude devices, and use Play App Signing** for this app.
Building a bundle also requires `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`, `ANDROID_UPLOAD_KEY_ALIAS`, and `ANDROID_UPLOAD_KEY_PASSWORD`.

If an automatic Play job fails, fix the cause and re-run the failed jobs in the same **Release** workflow run to retry the same tag.
You can also dispatch **Android** from `main` with a published tag and any track to promote an uploaded bundle or build a fresh one if it is missing.

Building and uploading a tag not yet on Google Play requires a Gradle build that reads `MINDROOM_ANDROID_VERSION_CODE`; use `v2026.11.428` or later.

`scripts/android-ci-version.mjs` maps each calendar release tag `vYYYY.M.N` to `versionName = YYYY.M.N` and `versionCode = (year - 2000) * 1_000_000 + month * 10_000 + n` (for example, `v2026.11.424` -> `26110424`). Starting in `26110xxx` guarantees every calver release sits strictly above the highest legacy Google Play `versionCode` (`4120899`, from `v4.12.6-mindroom.299`) while staying strictly monotonic across `n` (`0..9999`), month, and year rollovers up to Google Play's `2_100_000_000` limit.

## Moving the App Store app to this repository

The app keeps its App Store record (MindRoom AI, Apple ID 6760272172), bundle identifier `chat.mindroom.app` and team `DNA6966LGZ`; this repository's Xcode project already uses them. Only the repository Xcode Cloud builds from changes, so people who have the app get the next version as an ordinary update. These steps happen in GitHub, App Store Connect and the dev repository's `app-store/` tooling; nothing in them can be done from this repository.

1. **Retarget the old name.** Since 2026-11-07 UTC, `mindroom-ai/mindroom-chat` names this repository and the legacy client is `mindroom-ai/mindroom-chat-legacy`, so anything set up before then that names `mindroom-ai/mindroom-chat` reads this repository while it means the legacy client. Set the Primary Repository of every existing Xcode Cloud workflow that builds the legacy client to `https://github.com/mindroom-ai/mindroom-chat-legacy.git`, also for a workflow you only mean to disable, and set `app-store/source.env` in the dev repository to `mindroom-ai/mindroom-chat-legacy`. Do this before step 3: once Xcode Cloud may read this repository, a legacy workflow still on the old URL would start on its pushes.
2. **Finish what is in flight.** Let any legacy MindRoom Chat build or review that is under way end. Note the newest build: `./app-store/release.sh inspect` in the dev repository prints its version and build number (`target.version`, `target.build`, for example `4.12.421 (415)`).
3. **Give Xcode Cloud this repository.** In the `mindroom-ai` organization's GitHub settings, under GitHub Apps, configure the Xcode Cloud app and add `mindroom-ai/mindroom-chat` to the repositories it may read.
4. **Point a workflow at it.** In App Store Connect, open the app's Xcode Cloud tab and Manage Workflows, and make a workflow for this repository, most easily a duplicate of the one that builds the app today (its check runs are named `MindRoom.chat | Default | Archive - iOS`). In its workflow editor (the More button on the Manage Workflows page), set **Primary Repository** to `https://github.com/mindroom-ai/mindroom-chat.git`, the start condition to **Tag Changes**, **Tags beginning with v2**, the workspace to `ios/App/App.xcworkspace` with scheme `App`, and keep the Archive - iOS action and its TestFlight post-action as they were. Then disable the old workflow, or remove its start condition, so legacy MindRoom Chat pushes stop building. Both workflows belong to the same Xcode Cloud product and share its build counter. (Changing the primary repository on the product's Settings page, More Options, Change URL, moves every workflow at once instead; Apple describes both ways in its tech talk "Connect your project to Xcode Cloud".)
5. **Check the build counter.** On the Xcode Cloud Settings page, under Build Number, Next Build Number must be above the build noted in step 2. With the same product it already is; if Xcode Cloud ever starts from 1 again (a new product), set it there ("Setting the next build number for Xcode Cloud builds" in Apple's documentation).
6. **Build once.** Start the new workflow by hand from a release tag. If the commit you want is untagged, wait for its Release workflow or run `just release` to tag the head of `main`; if a newer release superseded it, build the newer tag instead, since the older commit will not get a tag.
7. **Point the release tooling at it.** In the dev repository, set `app-store/source.env` to `mindroom-ai/mindroom-chat`, this repository. `./app-store/release.sh inspect` checks only the head of `main`; run it once that commit has a release tag and a successful archive.
8. **Submit the tagged build.** The `./app-store/release.sh inspect` step in `app-store/README.md` needs a successful archive on the head of `main`. If that commit is untagged or still archiving, pick the newest release tag with a successful archive (as the dev repo's `submitting-ios-app-store` agent flow does) or wait for the next release.

An approved version cannot be uploaded again: App Store Connect rejects any later upload whose version is not higher than the newest approved one. To upload a fix after approval, cut a new release.

### Rolling back

- **Before any calendar version is approved:** enable the old workflow again and disable the new one, after checking that the old workflow's Primary Repository is `https://github.com/mindroom-ai/mindroom-chat-legacy.git` (step 1; if step 4 used Change URL, change it to that address), and set `app-store/source.env` back to `mindroom-ai/mindroom-chat-legacy`, the value of step 1 (not the one from before the move, which now names this repository); `./app-store/release.sh inspect` then names a legacy commit. Nothing on the App Store changes; TestFlight keeps the `2026.x` builds, which nobody has to install.
- **After a calendar version is approved:** the App Store holds `2026.M.N`, and a legacy MindRoom Chat build at `4.12.x` can no longer be uploaded. A rollback build needs a version above the live one; in this repository's scripts `IOS_MARKETING_VERSION` sets it, and the legacy client's scripts would need the same before they can ship again.
- **Automatic releases:** push `"autoRelease": false` in `package.json`. A release that should not exist can be deleted with `gh release delete <tag> --cleanup-tag --yes` while no build of it has reached App Store review. Its container image stays on GHCR under its tags until its package version is deleted there, and keeps `latest` if it holds it until a newer release takes it. When `docker buildx imagetools inspect` shows `latest` with the same digest as the withdrawn release, point `latest` at the newest remaining release that has an image first, with `docker buildx imagetools create --tag ghcr.io/mindroom-ai/mindroom-chat:latest ghcr.io/mindroom-ai/mindroom-chat:<that YYYY.M.N>` (a token with `write:packages`), and only then delete the package version, which would otherwise take `latest` with it.
- The build counter keeps counting whichever way; there is nothing to reset.

## Choices to revisit

- `N` starts at 0, as in the backend's tags (`v2026.11.0`). Starting at 1 means changing `nextVersion` in `scripts/calver.mjs` and its tests.
- TestFlight gets one build per release, not per push to `main`. For a slower cadence, turn off automatic releases and cut releases by hand.
