<div align="center">

<img src="public/res/branding/mindroom-logo.png" alt="MindRoom logo" width="120">

# MindRoom Chat

**The chat app for [MindRoom](https://github.com/mindroom-ai/mindroom): AI agents that live in your Matrix rooms.**

[![CI](https://github.com/mindroom-ai/mindroom-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/mindroom-ai/mindroom-chat/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Built on Matrix](https://img.shields.io/badge/built%20on-Matrix-000000?logo=matrix&logoColor=white)](https://matrix.org)
[![Platforms](https://img.shields.io/badge/platforms-web%20%7C%20iOS%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-6f42c1)](#native-apps)

[Website](https://mindroom.chat) · [Docs](https://docs.mindroom.chat/) · [MindRoom backend](https://github.com/mindroom-ai/mindroom) · [Run it](#quick-start) · [Self-host](#self-host)

</div>

https://github.com/user-attachments/assets/cce95193-1323-4aeb-9e5a-c0071b82304f

## What it is

[MindRoom](https://github.com/mindroom-ai/mindroom) runs AI agents as ordinary users on a [Matrix](https://matrix.org) homeserver, so people and agents share the same rooms. Any Matrix client can talk to them. This one is built for them: every conversation is a thread you can title, tag, pin and resolve; agent replies stream in live with their tool calls, model and usage; and a tool call that your MindRoom's [tool approval](https://docs.mindroom.chat/tool-approval/) rules hold back waits until you approve it.

It is also a complete Matrix client, with rooms, direct messages, spaces, end-to-end encryption and calls. It is a web app (React, TypeScript, Vite) on [`matrix-js-sdk`](https://github.com/matrix-org/matrix-js-sdk) with its Rust crypto, served as static files, with iOS, iPadOS and Android apps built with Capacitor and macOS and Linux desktop apps built with Electron from the same code.

## Highlights

- 🧵 **Threads first.** The Compact view shows one card per thread under a filter bar (status and sort, plus tags and search in the advanced filters); the Threads view shows the room's timeline with each thread behind a badge under its first message. Agents title their threads, and you rename, tag, pin or resolve them.
- ⚡ **Live agent replies.** Watch a reply stream in, with each tool call, the model it ran on and its token usage.
- ✋ **You stay in charge.** A tool call that MindRoom's [tool approval](https://docs.mindroom.chat/tool-approval/) rules gate waits on a card where you review its arguments. Calls that no rule matches run without asking unless `tool_approval.default` is `require_approval`.
- 🖼️ **More than text.** Agent canvases (HTML pages in sandboxed frames), the agent's computer as a remote desktop panel, schedules, background jobs, Connections, and pairing with a MindRoom on your own machine.
- ✍️ **A rich composer.** Markdown, mentions, emoji, custom emoji and stickers, attachments and voice messages.
- 🔒 **End-to-end encryption.** Private rooms you create here are encrypted by default. Set up device verification and recovery in Settings > Privacy & security. Chat supports key backup, a recovery password and a recovery key. Rooms that MindRoom creates for its agents start unencrypted unless their [room policy](https://docs.mindroom.chat/rooms/#room-policy) sets `encrypted: true`.
- 📞 **Calls.** Voice and video calls and screen sharing over MatrixRTC (LiveKit).
- 👥 **Every account.** Sign in with a password or single sign-on, register, and keep several accounts side by side.
- 🔎 **Find anything.** A command palette, message search, an Activity bell for mentions, replies, approvals and invites, a Threads page that groups your conversations by what they need, and an Explore page for public room directories.
- 🌍 **For everyone.** 17 languages (Arabic right to left), light and dark themes, keyboard shortcuts, and a start from cache when you are offline.
- 🐞 **Bug reports** from inside the app.
- 🔓 **Open source.** Apache-2.0, with any Matrix homeserver.

## Screenshots

<table>
  <tr>
    <td><img src="docs/screenshots/desktop-threads.png" alt="The Launch War Room in the Compact view: thread cards titled by agents, with tags, an approval request and a resolved thread, beside the room's members"></td>
  </tr>
  <tr>
    <td align="center">Compact view: titled thread cards, tags, pending approvals and room members</td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/desktop-thread-tools.png" alt="The Research agent answers in a thread after two tool calls, with a Markdown table comparing Q3 churn to SaaS benchmarks"></td>
    <td width="50%"><img src="docs/screenshots/desktop-approval-dark.png" alt="In the dark theme, the Code agent waits for approval before it runs a shell command, with a Review button above the composer"></td>
  </tr>
  <tr>
    <td align="center">Tool calls, tables and the model behind each reply</td>
    <td align="center">Approval rules hold a tool call until you review it</td>
  </tr>
</table>

<table>
  <tr>
    <td width="33%"><img src="docs/screenshots/phone-threads.png" alt="The thread cards of the Launch War Room on a phone"></td>
    <td width="33%"><img src="docs/screenshots/phone-thread-dark.png" alt="On a phone in the dark theme, the Research agent's answer with its tool calls and a table that scrolls sideways"></td>
    <td width="33%"><img src="docs/screenshots/phone-approval.png" alt="On a phone, the Code agent waits for approval of a shell command"></td>
  </tr>
  <tr>
    <td align="center">Threads on the phone</td>
    <td align="center">Agent answers, in the dark theme</td>
    <td align="center">Approvals on the go</td>
  </tr>
</table>

## Quick start

```bash
nix develop    # Node 24, npm, Python 3, just, and Chromium on Linux
just install   # npm ci
just dev       # http://127.0.0.1:4200
```

Without Nix, use Node 24.15+ or 26+ (`package.json` `engines`) and run `npm ci` and `npm run dev`.

The sign-in page offers `mindroom.chat` and `matrix.org`, and takes any other homeserver too. To talk to agents, sign in to the homeserver your MindRoom backend uses; its agents are ordinary Matrix accounts there, and chat needs nothing else. New to MindRoom? Start with its [Getting Started guide](https://docs.mindroom.chat/getting-started/), or [try hosted MindRoom](https://mindroom.chat/#hosted).

## Self-host

`just build` writes a static site to `dist/`. Serve it over HTTPS from the root of an origin, answer every path that is not a file with `index.html` (but a missing file under `/public/` with 404), send the framing headers that [`docs/deployment.md`](docs/deployment.md#serve) describes, and replace `config.json` to choose the homeservers people may sign in to and where the MindRoom API lives.

```bash
just build
cd dist && python3 ../scripts/serve.py 8090   # plain HTTP on every interface: for trying a build
```

`scripts/serve.py` adds the `index.html` fallback and the framing headers but no HTTPS; keep its port off untrusted networks and put an HTTPS server in front of any deployment.

[`docs/deployment.md`](docs/deployment.md) covers the build output, the service worker, framing headers and the nginx start scripts; [`docs/configuration.md`](docs/configuration.md) lists every `config.json` key.

## Native apps

The iOS, iPadOS and Android apps wrap the same build with [Capacitor](https://capacitorjs.com) (app ID `chat.mindroom.app`; on Android `com.mindroom_ai.app`), and the macOS and Linux desktop apps (macOS DMG, Linux `AppImage` and `.deb` for `x64` and `arm64`) wrap it with [Electron](https://www.electronjs.org) (`electron/`). [`docs/development.md`](docs/development.md#native-shells) shows how to build them, and [`docs/ios-release.md`](docs/ios-release.md) how releases reach the App Store, Mac DMG and Linux packages.

### Install mobile apps

- **iOS and iPadOS:** [App Store](https://apps.apple.com/us/app/mindroom-ai/id6760272172)
- **Android:** [Google Play](https://play.google.com/store/apps/details?id=com.mindroom_ai.app)

### Install desktop apps

Download installers from [GitHub Releases](https://github.com/mindroom-ai/mindroom-chat/releases), or install via package manager:

- **macOS (Apple Silicon and Intel):**

  ```bash
  brew install --cask mindroom-ai/tap/mindroom-chat
  ```

  Or download `MindRoom-Chat.dmg` from Releases. The macOS app updates itself automatically.

- **Linux `.deb` (Debian / Ubuntu, `amd64` and `arm64`, recommended on Ubuntu 24.04+):**

  ```bash
  sudo apt install ./MindRoom-Chat-amd64.deb   # or MindRoom-Chat-arm64.deb
  ```

  Includes an AppArmor profile for Chromium's sandbox. Update by installing a newer `.deb`.

- **Linux `AppImage` (`x86_64` and `arm64`):**
  ```bash
  chmod +x MindRoom-Chat-x86_64.AppImage       # or MindRoom-Chat-arm64.AppImage
  ./MindRoom-Chat-x86_64.AppImage
  ```
  Updates itself automatically. On distributions that restrict unprivileged user namespaces (such as Ubuntu 24.04+), the AppImage refuses to start without Chromium sandboxing; install the `.deb` instead.

On desktop, choose **Open as a separate app** for another account to give it its own app, icon, local data, and unread count.
The original app signs the account out only after you sign in to the separate app, both devices are verified, and no local message keys would be deleted.
If the original still holds message keys, it keeps the account so you can protect the keys and remove it yourself.
Use **Manage accounts** to open or edit your separate apps, or use **Accounts → Manage Accounts…** in the desktop menu even while signed out.
On Linux, launcher badges require a desktop shell that supports LauncherEntry and a matching desktop entry (including for the Default AppImage launcher).
While separate apps are open, MindRoom provides separate launcher identities and entries for them.
Each app's window title shows its own unread count even if the shell does not display launcher badges.
Quit all MindRoom apps before restoring the entire MindRoom data folder or replacing an app's account data.

In a private one-to-one agent call on a supported Mac, [sharing a window or display](docs/configuration.md#share-your-screen-with-a-voice-agent) does not give the agent control.
Sharing uses the call's existing encryption mode.
**Without end-to-end encryption, the call server can see what you share and hear the call audio.**

Live actions are available for a shared window only.
To let an already paired agent use an active Computer Access grant on that window, choose **Allow live desktop actions** in the call and physically click the confirmation shown by the Mac helper.
Commands and replies are always end-to-end encrypted between the agent and the helper.
If the helper cannot show this prompt or you do not approve within ten seconds, live actions remain off.
Choose **Stop live desktop actions** to keep talking and sharing without live actions.
A paused or stopped share, a participant change or a disconnect ends live actions.
Start a new share to opt in again.
If another person or device joins, sharing stays unavailable even after they leave.
In that case, leave and rejoin with just your device and the agent's device before starting a new share.
This does not change the existing grant.
Revoke Computer Access separately to remove it.

On the Apple Watch, MindRoom records a voice message into a room you pick with one tap, from the app, a complication or Siri, shows that room's threads with their answers, and lets you approve an agent's tool call or answer its question from your wrist, in end-to-end encrypted rooms too. Connect it from the iPhone app: Settings, Apple Watch. It needs watchOS 27 or newer.

On macOS and Linux, Control+Option+Space (Ctrl+Alt+Space on Linux, or Window > Quick Capture) opens Quick Capture: a small window that posts a note or a question as a new thread in a room you pick, and lists that room's threads with their answers. The Mac release also lets you attach a screenshot on macOS 14 or newer.

## Development

| Command                       | What it does                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `just dev`                    | Vite dev server on `http://127.0.0.1:4200`                                             |
| `just check`                  | The full local check: types, strict types, lint, unit tests, script tests and licenses |
| `just test [files]`           | Vitest unit tests, next to the code as `*.test.ts(x)`                                  |
| `just hs-up` / `just hs-down` | Start or remove a disposable Tuwunel homeserver for the end-to-end specs               |
| `just e2e [specs]`            | Playwright end-to-end specs                                                            |

[`docs/development.md`](docs/development.md) covers setup, the checks, the end-to-end specs and their parallel slots, and a real MindRoom backend with a stub model for the agent specs. Read [`AGENTS.md`](AGENTS.md) before you change code: it holds the rules and describes the `just` recipes.

## Documentation

| Page                                                   | Covers                                                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [`docs/development.md`](docs/development.md)           | setup, checks, end-to-end specs, native shells                                           |
| [`docs/perf-and-testing.md`](docs/perf-and-testing.md) | performance benchmarks, real-activity replay harness, and testing/verification scripts   |
| [`docs/deployment.md`](docs/deployment.md)             | the build, serving it, homeserver and MindRoom backend                                   |
| [`docs/configuration.md`](docs/configuration.md)       | `config.json`, `runtime-config.js` and build variables                                   |
| [`docs/architecture.md`](docs/architecture.md)         | folders, layers, and the MindRoom event formats                                          |
| [`docs/client-plugins.md`](docs/client-plugins.md)     | the client plugin API: the declaration, the client SDK, each kind of contribution, tests |
| [`docs/ios-release.md`](docs/ios-release.md)           | calendar versions `vYYYY.M.N`, `just release`, Xcode Cloud and the App Store app         |
| [`docs/design/reference/`](docs/design/reference/)     | the screenshots the app is compared with                                                 |
| [`AGENTS.md`](AGENTS.md)                               | rules for changing code, and the `just` recipes                                          |

## License

[Apache-2.0](LICENSE). [`NOTICE`](NOTICE) lists third-party material and its licenses.

## History

MindRoom Chat replaces the legacy MindRoom Chat client ([`mindroom-chat-legacy`](https://github.com/mindroom-ai/mindroom-chat-legacy)), a fork of [Cinny](https://github.com/cinnyapp/cinny) (AGPL-3.0); thanks to the Cinny authors for the client it grew from. In November 2026 it was rebuilt clean-room: files whose lines Bas Nijholt wrote for the legacy client were brought over, and he licenses his lines in them under Apache-2.0 (see [`NOTICE`](NOTICE)); everything else was written fresh, without the source of either earlier client. The record of the rebuild, which files came from where and the checks that proved it, is in the tree at release [`v2026.11.186`](https://github.com/mindroom-ai/mindroom-chat/blob/v2026.11.186/docs/provenance.md) (commit `fc19a488a`).
