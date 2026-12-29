# Configuration

A deployment configures the client in three places:

1. `config.json`, fetched each time the app starts. It holds nearly every setting.
2. `runtime-config.js`, a script that sets a few window globals before the app loads.
3. Environment variables at build time, for the version, the iOS bundle and client plugins.

The homeserver adds a few settings of its own through `/.well-known/matrix/client` (last section).

## config.json

The app fetches `/config.json` from the root of its origin before it shows anything (`src/app/config/ClientConfigLoader.tsx`). The file must hold a JSON object. Every key is optional, and a missing key means the default in the tables below, so `{}` is a valid configuration. The TypeScript type is `ClientConfig` in `src/app/config/useClientConfig.ts`.

- **Where it comes from.** `vite build` copies `config/mindroom.json` to `dist/config.json`, and the dev server answers `/config.json` with the same file. A deployment replaces `dist/config.json` with its own; no new build is needed.
- **When a change applies.** On the web the app starts with the copy it stored in `localStorage` at the previous start and fetches a fresh one in the background, and a changed file applies as soon as that copy arrives, in the same load. A fresh copy that changes `hashRouter` or `sidebar.showMindRoom`, which the router is built from, waits for the next load before it changes what the app displays. Connections server trust uses the fresh copy right away, independently of routing. After a non-authentication refresh failure, Connections can retry without reloading Chat. The native apps fetch it at every start.
- **Failures.** A redirect, 401, or 403 counts as an expired sign-in at the authenticating proxy. At startup or during a background refresh, it shows the configuration error screen instead of the app. Select **Sign in again** to start recovery (see `__AUTHENTICATION_RECOVERY_CONFIG__` below). Other background refresh failures leave the app open. Other startup failures show the error screen with **Retry**. If a stored copy is available, the error screen also offers to continue offline.
- **Requests.** `cache: no-store`, same-origin credentials, and redirects are not followed.

The configuration this repository ships (`config/mindroom.json`) sets `homeserverList` (`mindroom.chat`, `matrix.org`), `defaultHomeserver`, `allowCustomHomeservers`, `hashRouter` (off), `auth.allowRegistration`, `auth.requireAppleProvider`, `sidebar.showMindRoom`, `sidebar.mindRoomProvisioningUrl` (`https://mindroom.chat`), `welcome`, `splash`, `mindroom` (its own thinking messages, canvases on with canvas libraries off, no computer API origin), and `messageRendering` (`obsidian`, `readdlespark`). It enables `push.ios` and `push.android` through MindRoom's gateway `push.mindroom.chat`.

### Sign-in

| Key                               | Type             | Default                                                              | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `homeserverList`                  | string[]         | none                                                                 | Homeservers the sign-in, registration and password reset pages offer: suggestions under the Server field, or a drop-down when the choice is locked (below). Each entry is a server name (looked up through `/.well-known/matrix/client`) or a URL. HTTP is accepted only for localhost and private network addresses.                                                                                                                                 |
| `defaultHomeserver`               | number           | `0`                                                                  | Index in `homeserverList` of the preselected server. Out of range: the first entry. Without a list: `mindroom.chat`.                                                                                                                                                                                                                                                                                                                                  |
| `allowCustomHomeservers`          | boolean          | `true`                                                               | `false` locks sign-in to the listed servers: the Server field becomes a drop-down, and a server named in a link that is not on the list is replaced by the default, so a crafted link cannot send credentials elsewhere. With `true`, single sign-on and Sign in with Apple start at once only on the listed servers and the default; on any other server a press first names the host that receives the login and asks whether the person trusts it. |
| `auth.hideServerPickerWhenSingle` | boolean          | `false`                                                              | With `true` and exactly one server in `homeserverList`, the Server field is hidden and sign-in is locked to that server.                                                                                                                                                                                                                                                                                                                              |
| `auth.allowRegistration`          | boolean          | `true`                                                               | `false` removes the Register link and sends `/register/...` to the login page.                                                                                                                                                                                                                                                                                                                                                                        |
| `auth.disablePasswordLogin`       | boolean          | `false`                                                              | `true` hides the password form, and password registration, on every server. On `mindroom.chat` both are always off and registration is single sign-on only, whatever this says.                                                                                                                                                                                                                                                                       |
| `auth.requireAppleProvider`       | boolean          | `false`                                                              | With `true`, on `mindroom.chat` only: when the server offers no Apple sign-in, the single sign-on buttons are replaced by an error (an App Store rule).                                                                                                                                                                                                                                                                                               |
| `auth.poweredBy`                  | `{label, url}[]` | MindRoom (`https://mindroom.chat`) and Matrix (`https://matrix.org`) | The "Powered by" links under the sign-in card. `[]` hides the line. Each `url` must be an absolute `http`, `https` or `mailto` address; other entries are left out, and a value that is no list keeps the default.                                                                                                                                                                                                                                    |
| `auth.supportUrl`                 | string           | none                                                                 | A Support link under the sign-in card (`http`, `https` or `mailto`).                                                                                                                                                                                                                                                                                                                                                                                  |
| `auth.privacyUrl`                 | string           | none                                                                 | A Privacy link under the sign-in card (`http`, `https` or `mailto`).                                                                                                                                                                                                                                                                                                                                                                                  |
| `auth.termsUrl`                   | string           | none                                                                 | A Terms link under the sign-in card (`http`, `https` or `mailto`).                                                                                                                                                                                                                                                                                                                                                                                    |

### Branding

A company can put its own logo, name and footer on the signed-out pages without a new build: sign-in, registration and password reset (with every state inside their card: the server lookup, single sign-on, errors), and the Local MindRoom pairing page. The loading and error screens and the browser tab take the name too. Before the configuration has loaded, the loading and error screens go by the last configuration this browser loaded (a native app loads a fresh one at every start); on the very first start they show no name, as the deployment's is not known yet.

| Key                     | Type                                                  | Default           | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ----------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branding.title`        | string                                                | `MindRoom`        | The name beside the logo in the card's header (the page's heading), in the loading screens' line and at their bottom, and in the browser tab, where a signed-in account adds its unread count in front. Without it the tab keeps `MindRoom`. A title too long for the header ends in an ellipsis. An empty title (`""`) shows no name beside the logo, for a wordmark logo that shows it already: the logo alone is the page's heading, which screen readers name by the logo's `alt` text, and that text is the name, which the loading screens and the tab then show (with the default logo it stays `MindRoom`, and the tab keeps `MindRoom`). |
| `branding.logo.src`     | string (URL)                                          | the MindRoom logo | The logo in the card's header: an `https` URL, or a path on the app's own origin such as `/branding/logo.svg`, served beside `config.json`. Shown 28 pixels high and as wide as its proportions make it, up to 160 pixels. It is loaded without a referrer; if it does not load, the default logo is shown.                                                                                                                                                                                                                                                                                                                                       |
| `branding.logo.srcDark` | string (URL)                                          | `src`             | The logo in dark themes, under the same rules. Signed out, the app shows `defaultTheme` (below), else follows the system's light or dark setting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `branding.logo.alt`     | string                                                | `MindRoom Logo`   | Required with `src`: what screen readers say for the logo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `branding.footer.text`  | string, or a list of strings and `{label, url}` links | none              | A line under the card, before the credits. A list is read in order as one line, its links inside the text, each opened in a new tab, with `url` an absolute `http`, `https` or `mailto` address: `[{"label": "Example", "url": "https://example.com/source"}, " by ", {"label": "Example Co", "url": "https://www.example.com"}]` shows "Example by Example Co" with both names linked. Text keeps its spaces as written. Markup is shown as written, not rendered.                                                                                                                                                                               |
| `branding.footer.links` | `{label, url}[]`                                      | `[]`              | Links after the Support, Privacy and Terms links, each opened in a new tab. `url` must be an absolute `http`, `https` or `mailto` address.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

The credits and the Support, Privacy and Terms links stay under `auth` (above); `"poweredBy": []` hides the "Powered by" line. The footer shows, in this order: `branding.footer.text`, the credits, Support, Privacy, Terms, then `branding.footer.links`.

Values are checked when the configuration loads. A value that fails keeps its default and logs one `[branding]` warning in the browser console, so a typo never leaves the page blank:

- `branding` that is not an object: the whole look stays the default.
- A `title` that is not text: the default title.
- A `logo` without `alt` text, or whose `src` is not an `https` URL or on the app's own origin (`http` elsewhere, `data:`, `blob:`, `javascript:` and others are refused): the default logo. A refused `srcDark` makes dark themes show `src`.
- A `footer` that is not an object, or `text` that is neither text nor a list: no footer text. In a `text` list, a link whose `url` is refused shows its label as plain text, and an entry without a label is left out.
- A link without a label or with another scheme, in `branding.footer.links` or `auth.poweredBy`: that link is left out, the others stay.

Not covered by `branding`: the welcome page (`welcome.*` below), the favicon, the web app manifest and home screen icons, notification titles, the device name a sign-in gives the session (`MindRoom Web`), and the native apps' names.

An example:

```json
{
  "branding": {
    "title": "Example Co",
    "logo": {
      "src": "https://www.example.com/chat-logo.svg",
      "srcDark": "https://www.example.com/chat-logo-dark.svg",
      "alt": "Example Co"
    },
    "footer": {
      "text": "Example Co team chat. Ask the help desk for an account.",
      "links": [
        { "label": "Imprint", "url": "https://www.example.com/imprint" },
        { "label": "Help desk", "url": "mailto:help@example.com" }
      ]
    }
  },
  "auth": {
    "privacyUrl": "https://www.example.com/privacy"
  }
}
```

The MindRoom web client Helm chart (`cluster/k8s/client` in the MindRoom repository) deep-merges `config.values` into its generated `config.json`. A nonempty `config.values` requires `config.create: true` and both `config.data` and `config.existingConfigMap` to be empty.

If you supply your own JSON, edit it in `config.data` or the external ConfigMap. To switch to `config.values`, move your settings there and let the chart generate the file:

```yaml
config:
  values:
    branding:
      title: Example Co
      logo:
        src: https://www.example.com/chat-logo.svg
        srcDark: https://www.example.com/chat-logo-dark.svg
        alt: Example Co
      footer:
        text: Example Co team chat. Ask the help desk for an account.
        links:
          - label: Imprint
            url: https://www.example.com/imprint
```

### Theme

`defaultTheme` names the palette shown on signed-out pages and in the signed-in workspace frame before anyone picks a theme, regardless of the system's light or dark preference. Choose one of these names:

- Light: `light`, `silver`, `sakura`, `matcha`, `catppuccinLatte`, `gruvboxLight`, `solarizedLight`.
- Dark: `dark`, `midnight`, `butter`, `green`, `orange`, `black`, `ocean`, `wine`, `synthwave`, `catppuccinMocha`, `dracula`, `gruvboxDark`, `nord`, `rosePine`, `solarizedDark`, `tokyoNight`.
- `custom`, if `customTheme` supplies at least one valid color or font override.

People keep their own valid picks. The deployment default fills an unpicked fixed theme or the unpicked system theme of its own kind. Turning System Theme on keeps it as that kind's pick. With no valid default or personal picks, System Theme uses Light and Dark. Turning it off without a fixed pick uses Light. The first screens use the configuration cached from the last start; on a browser's first start, the theme changes after `config.json` loads.

Conversations start with neutral surfaces that follow the system and retain an accessible workspace accent. In **Settings > Appearance**, choose **Conversation appearance** (System, Light, or Dark), or turn on **Apply theme to conversations** to use the workspace palette throughout the app. Both choices are local to this device. Upgrades keep full theming on devices that already had theme picks or had turned off System Theme. A selected Custom theme's fonts still apply throughout.

Two optional `config.json` keys control what signed-in conversations use before the device makes its own choices:

- `defaultApplyThemeToConversations` (`true` or `false`, default `false`): whether to use the workspace palette throughout the app.
- `defaultConversationAppearance` (`"system"`, `"light"`, or `"dark"`, default `"system"`): the neutral reading appearance when the workspace palette is not applied to conversations.

The two defaults are independent. A device's explicit choice, including `false` or `"system"`, overrides only its matching default. Missing or invalid config values use the built-in defaults. Neither key changes signed-out branding.

For example, use a Green workspace with neutral dark reading on devices that have not chosen their own appearance:

```json
{
  "defaultTheme": "green",
  "defaultApplyThemeToConversations": false,
  "defaultConversationAppearance": "dark"
}
```

A valid `customTheme` appears as **Custom** in Settings > Appearance and in the command palette, even if it isn't the default. Set `label` to non-empty text without control characters or line breaks to give it a different display name. The configuration and saved theme ID do not change.

Set `base` to any built-in theme above to inherit its palette and light or dark UI chrome. A valid `base` takes precedence over `dark`. Without a valid `base`, `dark: true` uses Dark, and `dark: false` or an omitted flag uses Light. Set only the palette tokens you want to change:

| `palette` groups                                         | Tokens                                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `Background`, `Surface`, `SurfaceVariant`                | `Container`, `ContainerHover`, `ContainerActive`, `ContainerLine`, `OnContainer`        |
| `Primary`, `Secondary`, `Success`, `Warning`, `Critical` | All container tokens above plus `Main`, `MainHover`, `MainActive`, `MainLine`, `OnMain` |
| `Other`                                                  | `FocusRing`, `Shadow`, `Overlay`                                                        |

Colors must be opaque `#RGB` or `#RRGGBB`, except the `Other` group also accepts `#RGBA`, `#RRGGBBAA`, `rgb(...)` and `rgba(...)`. RGB functions accept comma or space/slash syntax, integer channels from 0 to 255, and optional alpha from 0 to 1 or 0% to 100%. Check text, control, and state contrast against both your overrides and the colors inherited from the base palette.

`fonts.body` and `fonts.mono` are optional comma-separated local or system font-family stacks, each up to 240 characters. Quoted family names may contain only letters, digits, spaces, underscores (`_`), periods (`.`), and hyphens (`-`). No remote font URLs or `@font-face` rules are loaded. A fonts-only theme is valid.

Invalid fields are ignored individually, with a console warning per issue per loaded configuration. If no valid overrides remain, Custom is unavailable. If Custom is removed and there is no valid `defaultTheme`, someone who picked it as their fixed theme falls back to following the system. If Custom is removed or changes kind, a saved pick that no longer fits its light or dark system slot counts as unset. Neither fallback erases the saved preference.

```json
{
  "defaultTheme": "custom",
  "customTheme": {
    "base": "nord",
    "label": "Polar Night",
    "palette": {
      "Primary": { "Main": "#8ED8C4", "OnMain": "#142B24" },
      "Other": { "FocusRing": "rgb(142 216 196 / 60%)" }
    },
    "fonts": {
      "body": "'Avenir Next', system-ui, sans-serif",
      "mono": "Menlo, monospace"
    }
  }
}
```

### Routing

| Key                   | Type    | Default | Effect                                                                                                 |
| --------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `hashRouter.enabled`  | boolean | `false` | `true` keeps routes after `#` (`/#/home/`), for hosts that cannot answer every path with `index.html`. |
| `hashRouter.basename` | string  | `/`     | Prefix of the routes inside the hash. Read only when `enabled` is `true`.                              |

### Navigation and Local MindRoom

| Key                               | Type         | Default                  | Effect                                                                                                                                                                                                                            |
| --------------------------------- | ------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sidebar.showThreads`             | boolean      | `true`                   | `false` hides the Threads button in the icon rail and its switch in Settings.                                                                                                                                                     |
| `sidebar.showExploreCommunity`    | boolean      | `true`                   | `false` hides the Explore and Create Space buttons in the icon rail and their switches in Settings.                                                                                                                               |
| `sidebar.showMindRoom`            | boolean      | `true`                   | `false` turns Local MindRoom off: no icon rail entry or switch for it, no Settings page, no Local MindRoom notice on the welcome page, and `/connect` (pairing links included) goes to `/`.                                       |
| `sidebar.mindRoomProvisioningUrl` | string (URL) | the account's homeserver | Origin of the provisioning service that pairs a Local MindRoom (`/connect`, Settings, and the welcome notice). An account whose homeserver has another origin cannot sign in to that service, so it gets no Local MindRoom entry. |

After live server sync, accounts see a quiet notice linking to Local MindRoom settings if they have no joined rooms, pending invites, or active Local MindRoom connections, provided the provisioning service is available.

On top of these, each person picks which of Threads, Canvases, Connections, Explore Community, Create Space, Search (the command palette) and Local MindRoom their own rail shows, in Settings > App > Sidebar.
The choice is stored in the account's `io.mindroom.settings` account data, so it follows the account to every device; a button the deployment hides has no switch there.
A hidden page stays reachable: Threads, Connections and Explore Community from the ⋮ menu of Home, Create Space from the command palette, the command palette from its keyboard shortcut (Ctrl + K, or ⌘ K on Apple devices), and Local MindRoom from its Settings page.

The rail's account menu names the signed-in account, shows its status when the server supports it, and offers Add account, Settings, and Log out.
Log out asks for confirmation first.
With more than one account on the device, the menu lists each other account for quick switching and offers Manage accounts to open the Accounts dialog, where an inactive account can be removed.
On desktop, **Manage accounts** is always available, and its **Separate apps…** button opens the separate app editor.
Use **Open as a separate app** next to another account to open a new app, then sign in there.
Once the other app reports that account, choosing it from the account menu opens the other app instead of switching in this window.
**Switch** in **Manage accounts** still switches in this window, even if the other app is signed in.
Verify the other app and check that its encrypted messages are readable before removing the original copy in **Manage accounts**.
Signing out of the other app or deleting it makes the original copy switchable from the account menu again.
If the original app is signed out, choose the retained account on its sign-in page without signing in again.

Thirteen more preferences follow the account to every device: Markdown, Enter for a new line, hiding membership changes, hiding profile changes, Show Tool Calls, Show usage details, link previews in unencrypted rooms, hiding typing and read receipts, the 24-hour clock, the date format, what Send does while an agent replies, Media compression, and Compress large files (.zip). Settings labels each of them "Your account (all devices)".

Chat stores these preferences in `io.mindroom.client.settings`, separate from `io.mindroom.settings`, which other MindRoom clients also write. A change applies right away, even offline, and syncs when the device is back online. When a session first syncs, Chat copies earlier device choices that differ from the defaults only where the account has no value yet. Account data is not encrypted, so the homeserver can read these preferences.

Other app preferences, such as language, theme, zoom, layout, media loading, link previews in encrypted rooms, and developer tools, stay on the device. Matrix settings such as notification rules are stored separately on the homeserver.

### Explore

| Key                                 | Type                           | Default | Effect                                                                                                                                       |
| ----------------------------------- | ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `featuredCommunities.spaces`        | string[] (room IDs or aliases) | `[]`    | Spaces on the Explore page's Featured section.                                                                                               |
| `featuredCommunities.rooms`         | string[] (room IDs or aliases) | `[]`    | Rooms on the Featured section.                                                                                                               |
| `featuredCommunities.servers`       | string[] (server names)        | `[]`    | Servers whose public room directories the Explore navigation lists, after the account's own server.                                          |
| `featuredCommunities.openAsDefault` | boolean                        | `false` | `true` makes the Explore button open the Featured section instead of the own server's directory, when there is no Explore page to return to. |

### Creating rooms

| Key                               | Type    | Default | Effect                                                                                    |
| --------------------------------- | ------- | ------- | ----------------------------------------------------------------------------------------- |
| `createRoom.defaultEncryption`    | boolean | `true`  | Initial encryption switch value for private rooms. Chat creates public rooms unencrypted. |
| `createRoom.showEncryptionOption` | boolean | `true`  | `false` hides the encryption switch; the default above still applies.                     |
| `createRoom.defaultFederation`    | boolean | `true`  | Initial state of the federation switch for new rooms and spaces.                          |
| `createRoom.showFederationOption` | boolean | `true`  | `false` hides the federation switch for rooms and spaces.                                 |

With `showEncryptionOption: false` and `defaultEncryption: false` together, the welcome page also stops asking people to set up key backup.

### Encryption

| Key                                | Type    | Default | Effect                                                                  |
| ---------------------------------- | ------- | ------- | ----------------------------------------------------------------------- |
| `encryptionRecovery.promptAtStart` | boolean | `true`  | Automatically prompts unverified sessions to set up or unlock recovery. |

The prompt appears once per account per app start when the account is in an encrypted room. Setting both `createRoom.defaultEncryption` and `createRoom.showEncryptionOption` to `false` also turns off the prompt. Dismissing it before verification pauses it for 7 days for that account on this browser. Verification or signing out clears the delay. Recovery is still available in Settings.

### Tour

| Key                 | Type    | Default | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tour.offerAtStart` | boolean | `true`  | The app offers the interface tour (how threads work, in a Quick and a Full level) on a card until the account answers it: once the first sync of a start has completed, to an account whose `io.mindroom.settings` account data has no `tourOffered: true`. Either tour button, the dismiss button, or opening the tour from elsewhere answers it for the account on every device; `false` stops the initial offer and automatic contextual tip cards (such as the one-time resolve-threads tip stored under `dismissedTips` in `io.mindroom.settings`). The Help & guides menu (`?`), command palette, Settings (About), welcome page and empty Compact room entries stay available. |

### Mac app

| Key                  | Type    | Default | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `macApp.offer`       | boolean | `false` | `true` points a browser on a Mac at the Mac app (never the native app, nor an iPad, which reports a Mac): once the first sync of a start has completed, a card at the foot of the room list, or a one-line banner at the top of the page where there is no room list beside it, until the account answers it, which Download, Not now or the dismiss button does for the account on every device (`macAppOffered: true` in its `io.mindroom.settings`); it waits while the tour's offer is due. It also adds Download Mac app to the Home menu and a MindRoom for Mac row to Settings (About), with the disk image and, for the public app, the Homebrew command. The menu entry and row stay after the answer. Anything but `true` leaves all three out. |
| `macApp.downloadUrl` | string  | unset   | HTTPS URL of the disk image for a deployment that builds its own Mac app, for example `https://downloads.example.com/MindRoom-Chat.dmg`. All Mac app download links use this URL, including the browser pairing prompt, which does not require `macApp.offer`. The client does not query GitHub for releases or show the public Homebrew command. Missing or invalid URLs use the public Mac app instead. For downloads on Chat's own origin, serve the disk image under `/public/` or list its path in `window.__SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__` so the service worker does not serve the app shell instead.                                                                                                                         |

<a name="share-a-picture-with-a-voice-agent"></a>
<a name="share-your-screen-with-a-voice-agent"></a>

#### Share your camera or screen with a voice agent

Use **Share with** in the call controls of the primary Mac app (macOS 15.2 or newer) to choose an ordinary window or an entire display.
On Mac, mobile, and the web, use **Start Camera** in an eligible call and confirm **Share camera** to start OpenAI live camera viewing.
This requires an invite-only agent call with exactly your device and the agent's device.
The agent's device must be signed by its owner and publish media that matches the call's encryption mode.
Viewing does not require pairing or grant control.
If asked for Screen Recording, open System Settings, allow MindRoom Chat under Privacy & Security → Screen & System Audio Recording (add the app with **+** if necessary), and relaunch the app before trying again.
Chat does not retry desktop screen recording automatically.

In the Mac screen picker, use that Mac’s mouse or trackpad for **both clicks**: select a source, then check the agent and confirm one of the available modes.
Remote clicks and automated clicks cannot approve sharing in the picker.

- **Share stills** works with a window or entire display and sends a continuous, video-only track to the agent even during silence.
  The speech model does not watch the track, and MindRoom sends at most one recent still to a [compatible delegate](https://github.com/mindroom-ai/mindroom/blob/main/docs/voice-calls.md#stills-for-delegated-questions) for a spoken request that it delegates.
- **Start live view** is a separate choice for a window or display, shown when the agent’s current call device advertises native video and the Mac app supports it.
  This requires an OpenAI `gpt-live-1.2` call profile with `native_video: true` on a backend that advertises it.
  Without that advertisement, **Share stills** remains available.
  The agent forwards the video to OpenAI so GPT-Live can follow changes even during silence, and native viewing does not attach stills to delegated requests.
  The advertisement is not approval: Chat waits for the agent's authenticated readiness before sending pixels and for the first fresh sample to be admitted before showing the share as active.
- **Share camera** requires the agent to advertise native camera support as well, and sends live camera video to OpenAI after the same readiness check.
  Camera sharing has no stills fallback.
  In the native iOS app, choose the front or rear camera before sharing.
  If iOS interrupts the camera or you switch apps, Chat pauses camera sharing and automatically resumes the same camera when it is available again in the same private call.
  Flipping the camera in the native iOS app clears the old preview and waits for the agent to acknowledge video from the newly selected lens before showing it as live.
  Chat does not send camera video in the iOS background.
  A camera permission denial also stops sharing.
  **Stop Camera** is available while paused and cancels automatic resume.
  Camera sharing can also resume after the app automatically reconnects the same call with the same agent.
  Ending the call, manually leaving and rejoining, reloading, or losing the private sharing conditions cancels automatic resume.
  Outside the native iOS app, hiding the browser tab stops camera sharing and it does not resume automatically.

Hiding or minimizing the Chat desktop window stops every visual share.
Visual sharing never shares system audio.
Use **Cancel sharing request** while choosing a screen source, or **Stop** once Chat starts publishing, even before the agent confirms the share.
If the agent does not confirm a sample during the 15-second startup window, Chat stops without switching modes.
Confirmation does not mean the model has seen the sample or answered.

**Sharing uses the call's existing encryption mode.**
Without end-to-end encryption, the call server can see or alter what you share and hear or alter the call audio.
Both confirmation dialogs warn you before you share in such a call.
A window includes content behind other windows, while a whole display can show notifications, menus, and newly opened windows.
Chat filters known credential apps and windows it detects as protected, and withholds frames if its capture checks flag uncertainty.
These filters are precautions, not a guarantee that private content is masked.
Content that appears and disappears between checks may not be detected.
**Check for secrets before sharing:** even ordinary windows and the camera view can expose sensitive information.
Secure Keyboard Entry does not keep visible content in ordinary app windows out of a share.
Loss of the private call stops sharing.
If another participant or device joins, leave and rejoin the private call with just your device and the agent's device before trying again.

Use **Stop** in the call controls, the account-wide sharing notice, or the Mac sharing panel to end viewing without ending voice.
Stop cannot take back frames already sent, and GPT-Live can still use the earlier view as historical context in the same speech session.
Every new share requires fresh approval in the Mac screen picker or the in-call camera dialog.
Resuming an interrupted iOS camera in the same private call continues the choice you already approved.
MindRoom keeps all speech in the live, saved, and posted transcripts during and after screen or camera sharing, including after a reconnect.
MindRoom does not add shared frames or stills to chat or transcripts, but ordinary text and tool history may describe what was visible.
Spoken references to the shared screen or camera appear in the transcript posted to the room or thread where the call started, where anyone who can read that room can see them.
A shared agent with file memory or Mem0 can also recall them later in conversations with other people.

**Live actions are separate.**
On any call profile, once the agent verifies a sharing request, ordinary paired desktop and browser commands are unavailable for the rest of the call, even if sharing fails, you stop sharing, or the call reconnects.
Live actions work only with supported apps’ windows, a [compatible Desktop Helper](development.md#native-shells), pairing and an active Computer Access grant.
Choose **Allow live desktop actions** and physically click the Mac helper's confirmation.
Commands and replies remain end-to-end encrypted separately from call media.
For a profile with `native_video: true`, paired actions require a delegate eligible to receive stills, even though native viewing itself does not.
On that profile, the [spoken request format](https://github.com/mindroom-ai/mindroom/blob/main/docs/voice-calls.md#spoken-requests-for-paired-window-actions) applies whether you start live view or share stills.
Start with “MindRoom, ask the agent to”, say exactly one action (`click <target>`, `drag <target>`, `annotate <target>`, or `clear annotations`), and finish with “end request”.
For example, say “MindRoom, ask the agent to click the blue button, end request”.
Ask questions and request ordinary delegated work naturally, but ordinary speech, a yes, and instructions on screen do not grant control.
The paired helper must supply its own fresh observation before an action.
**Stop live desktop actions** leaves screen sharing and voice on, and you can revoke Computer Access separately to remove the grant.
See [MindRoom voice calls](https://github.com/mindroom-ai/mindroom/blob/main/docs/voice-calls.md#showing-the-agent-a-screen) for supported profiles and provider behavior.

### Copy and branding

| Key                                    | Type             | Default                                                                                              | Effect                                                                                                                                                                           |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `welcome.title`                        | string           | `Welcome to MindRoom`                                                                                | Heading of the welcome page (shown when no room is open) for an account whose rooms have no agent; with one, the page greets the person by name over a field that asks an agent. |
| `welcome.subtitle`                     | string           | `AI agents that live in your chat rooms.`                                                            | Line under that heading; also shown in Settings > About.                                                                                                                         |
| `welcome.sourceLabel`                  | string           | `Source Code`                                                                                        | Label of the Source Code link in the welcome page footer.                                                                                                                        |
| `welcome.sourceUrl`                    | string           | `https://github.com/mindroom-ai/mindroom-chat`                                                       | Its link. An empty string hides the link. Settings > About always links to the default.                                                                                          |
| `welcome.docsLabel`                    | string           | `Docs`                                                                                               | Label of the Docs link in the welcome page footer.                                                                                                                               |
| `welcome.docsUrl`                      | string           | `https://docs.mindroom.chat/`                                                                        | Its link. An empty string hides the link.                                                                                                                                        |
| `welcome.poweredBy`                    | `{label, url}[]` | MindRoom and Matrix                                                                                  | The "Powered by" links on the welcome page. `[]` hides the line.                                                                                                                 |
| `splash.loadingMessages`               | string[]         | `Loading MindRoom` (with `branding.title` for the name), translated                                  | The startup screen shows one of these, picked at random at each start. Blank entries are skipped.                                                                                |
| `mindroom.thinkingPlaceholderMessages` | string[]         | `Making progress`, `Almost there`, `Boosting the GPUs`, `Checking the thread`, `Composing the reply` | Shown in turn, every 3.6 seconds, while an agent's reply still reads `Thinking...`. Blank and non-string entries are skipped; an empty list means the defaults.                  |

A `welcome` text equal to its English default is shown translated into the app language; any other text is shown as written in every language.

### Messages

| Key                                            | Type     | Default | Effect                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messageRendering.additionalAllowedUriSchemes` | string[] | `[]`    | Link schemes that message HTML may use besides `https`, `http`, `ftp`, `mailto` and `magnet` (for example `obsidian`). Entries are lower-cased and a trailing `:` or `://` is dropped. Schemes that run script, read local files or embed documents (`javascript`, `vbscript`, `data`, `file`, `blob`, `about` and others) are always refused. |
| `messageRendering.linkFavicons`                | boolean  | `true`  | Show inline site icons from the homeserver.                                                                                                                                                                                                                                                                                                    |

Set `messageRendering.linkFavicons` to `false` to turn off inline site icons without changing preview cards.
The app waits for a fresh deployment configuration before requesting icons.
Icons require **Url Preview** and automatic media loading, and never load in encrypted rooms, even with encrypted previews enabled.
Only visible links eligible for previews can get an icon; spoilers, app and Matrix links, and links with credentials, custom ports or private-looking hosts are excluded.
For an icon the app sends only `https://<hostname>/favicon.ico` to the signed-in homeserver, never the original link or a request to an external icon service.
The homeserver can see the requested hostname and the linked website sees the homeserver's request, not the reader's device.
The app accepts only direct ICO and PNG previews up to 256 KiB, and PNG dimensions must not exceed 256 × 256 pixels.
It loads the original authenticated Matrix media without following redirects at either step.

### MindRoom features

| Key                                          | Type                    | Default | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mindroom.canvas.enabled`                    | boolean                 | `true`  | Agent canvases: the canvas panel in rooms, and the Canvases button in the icon rail, which each person can hide in Settings > App > Sidebar. `false` turns them off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mindroom.canvas.libraries`                  | boolean                 | `false` | `true` lets canvas pages load scripts, styles and fonts from `https://cdn.jsdelivr.net/npm/`. The CDN then sees which files a viewer loads, and a page can put data in those addresses. With this and `remoteAssets` off, a canvas page can load nothing from outside. Chart.js, D3, Mermaid and KaTeX, which Chat serves itself to a page that names them, need no switch.                                                                                                                                                                                                                                                                                                                                                                                        |
| `mindroom.canvas.remoteAssets`               | boolean                 | `false` | `true` lets canvas pages load scripts, styles, images, fonts and media from any `https:` address, so a page can preview a website as a browser shows it. Fetching data, frames, workers and form submissions stay blocked. Every host a page names then sees the viewer's address and when they look, and a page can put data in the addresses it loads.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `mindroom.computers.apiUrl`                  | string (origin)         | `""`    | Default MindRoom backend origin for agent computers and a trusted origin for [Connections in Chat](#connections-in-chat), for example `https://mindroom.example.org`. Use HTTPS (HTTP only for localhost or private addresses) with no path, query, fragment or credentials; any other value counts as unset. If unset, computers use the origin room agents publish as `io.mindroom.server` state. A personal value saved in Agents & servers takes precedence for computers; saving an empty value turns off computers and Connections for that Matrix account on this device. When configured, it is also the room's MindRoom server for call transcripts and plugin routes, unless the room's agents publish an origin on `mindroom.computers.trustedApiUrls`. |
| `mindroom.computers.trustedApiUrls`          | string[] (origins)      | none    | Additional trusted MindRoom backend origins for [Connections in Chat](#connections-in-chat) and for room server discovery (`io.mindroom.server`), which call transcripts and plugin routes use. With this key or `apiUrl` set, a published origin counts only if it matches either; an empty list adds no origins. Entries follow `apiUrl`'s rules, and invalid entries are skipped. Without either key, room discovery accepts origins published by accounts that look like agents and logs a warning; that alone does not trust an origin for in-app Connections.                                                                                                                                                                                                |
| `mindroom.uiActions.autoOpenFromHomeservers` | string[] (server names) | none    | Agents whose user ID is on one of these servers may open panels in the client without a click (`io.mindroom.ui_action` events: show the computer, show a canvas, open the members panel, open a Settings section). Only events that arrive live, within 60 seconds, while the app is in the foreground count, and only for the member the agent answered: any joined member can open a canvas made for someone else, with its button. Without the key no agent can.                                                                                                                                                                                                                                                                                                |

### Connections in Chat

Open **Connections** in the sidebar or in Home's **⋮** menu. In **Settings > MindRoom > Agents & servers**, find **Connected accounts** and click **Open Connections**.
In the model picker, **Manage accounts** opens **Model accounts** directly. Use **Back to chat** to return to where you started.

Connections opens to **Agents & tools** and shows the signed-in Matrix account and the MindRoom server it is managing. Choose the server if there is more than one.
On a phone, tap **Connections** to choose another section; on a wider screen, use the side list.

- **Agents & tools:** Review the services and tools available to each agent, and connect, reconnect or remove service accounts. Search for an agent, tool or service. The list starts **By agent**; Chat remembers your choice of **By agent** or **By service** on this device for the current Matrix account and MindRoom server. A link to a specific agent opens **By agent** without changing your saved choice.
- **Model accounts:** Manage personal model sign-ins and see plan, usage and reset details when the server provides them.
- **Agent Keys:** Add keys or explicitly reuse an account for an agent, set request restrictions and limits, and review request history.
- **Contacts:** Review requests, adjust rules and tool access before accepting, and manage existing contacts.
- **External apps:** Set up an MCP client, select the tools available to external apps, and revoke connected clients.

Available sections and actions depend on the server configuration and your account's permissions. You need access to at least one agent, and Connections does not grant dashboard access or override agent permissions.

Depending on the service and setup, a connected account may be for you alone on one agent or across eligible agents, shared by people using one agent, or shared by people using eligible agents that draw from the server's common store for that service.
Several eligible agents can use the same connection without a separate sign-in or a new grant for each agent.
Review who can use the account before connecting it, removing it or allowing reuse.
If that changes, reopen Connections and review who can use it before deciding again.

#### Choose a trusted server

Chat uses the server you save for this Matrix account on this device and the origins the deployment trusts with `mindroom.computers.apiUrl` or `mindroom.computers.trustedApiUrls`.
Finding a server in a room or opening a link does not make that server trusted for in-app Connections.
If **Server in use** in **Agents & servers** shows a discovered server, verify the address with its operator, then select the **Use** button labeled with that server's address and reopen Connections.
To enter an address yourself, go to **Advanced > Computer service URL** on that page and click **Save computer service**. Use the backend's HTTPS origin, without `/connections/`; plain HTTP is only for loopback development in Chat's workspace.

#### Open the standalone portal or finish provider sign-in

Older server releases do not support in-app Connections. Select **Open in Browser** to use the standalone portal, which does not ask you to enter a return code in Chat.
On web Chat, you can also open a configured private HTTP server or a room-discovered server (when your homeserver binds OpenID tokens) this way without trusting it for in-app Connections.
You can also go directly to `/connections/` on a MindRoom backend you trust, even if you have not saved it in Chat. Sign in there if prompted.

Links to known Connections pages, such as **Agent Keys** or **Model accounts**, open in Chat when the server is trusted for in-app Connections. On web Chat, if Chat knows the server only through discovery, the link can still open its exact destination in a signed-in browser popup when the homeserver binds OpenID tokens to that server.

Before starting a grouped sign-in, the server checks that the eligible services match exactly the services shown in Chat. If they do not match, connect each service individually.
When Chat shows **Continue in browser**, authorize the provider there. Automatic completion requires Chat, the MindRoom server and the callback page to share an origin, and Chat and the callback page to be open in the same browser.
In native Chat, in a different browser or origin, or if delivery is blocked or otherwise fails, copy your own **Return code** into the original Connections prompt and choose **Submit code**. Never paste it into a conversation.
Check which services are connected before retrying a sign-in.
After opening the browser, press Escape or choose **Hide for now**, then choose **Resume sign-in** when ready. The prompt is available only while the service you started from stays open. Collapsing it, filtering it out, or switching the grouping or section discards the pending sign-in in Chat.
If **Model accounts** gives you a device code, follow its instructions instead: enter that code on the provider's sign-in page.

#### Server compatibility

Use a MindRoom backend with support for in-app Connections and a Matrix homeserver that binds OpenID tokens to the backend origin. Set `MINDROOM_PUBLIC_URL` to the reachable backend origin.
For self-hosted web Chat, allow its exact origin if it is not already allowed by the backend's `MINDROOM_CONNECTIONS_ALLOWED_ORIGINS` policy. To enable Android against a remote backend, include `https://localhost` in that JSON list, retaining the web origins you still use.
On a shared origin, update web Chat first.
Before updating MindRoom, verify that `/manage-connections/` opens in Chat on both navigation and reload and that `/connections` still reaches the standalone backend.
If the browser is still running an older copy of Chat, reload Chat to get the update, then reopen the original report or portal link.
See the [backend Connections settings](https://docs.mindroom.chat/connections-portal/#settings) and [Chat deployment routing](deployment.md#serve).

### Client plugins

A build can include client plugins (`MINDROOM_CLIENT_PLUGINS`, under [Build-time variables](#build-time-variables)). Each has a section of its own under `plugins`, named by its id, which it reads whenever it renders, so the section applies as the settings above do.

| Key                      | Type    | Default | Effect                                                                                 |
| ------------------------ | ------- | ------- | -------------------------------------------------------------------------------------- |
| `plugins.<id>.enabled`   | boolean | `true`  | `false` hides everything the plugin `<id>` contributes, such as its message renderers. |
| `plugins.<id>.<setting>` | any     | none    | The plugin's own settings, as it documents them.                                       |

`?plugins=off` in the page address, before any `#` (`https://chat.example.org/?plugins=off`), turns every plugin off for that page load, a quick way to tell whether a problem comes from what a plugin shows. Either way a plugin's code still loads with the app and only what it contributes is hidden, so neither helps when a plugin fails while its code loads, which stops the app from starting. A logout in a page load with `?plugins=off` still deletes the plugins' storage for the account, but does not ask the plugins to forget it ([`client-plugins.md`](client-plugins.md#account-storage)).

### Error reports

| Key                          | Type          | Default              | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errorReporting.dsn`         | string (DSN)  | none                 | DSN of a Sentry-compatible collector such as GlitchTip, `https://<public key>@<host>/<project id>`. HTTPS only; any other value counts as unset. Set, the client reports uncaught errors, unhandled rejections, crashes its root error boundary catches, entering the sync error state (with the `errcode`), messages still undecryptable after a minute (counted by failure code), failed sends (with the `errcode` and event type), main-thread blocks of 2 seconds or more, and rooms that take 3 seconds or more to show their messages. Each report carries the build (`version.json`'s `version` as the release), the browser, the viewport and the route template, such as `/home/:roomIdOrAlias/:eventId?/`. Reports never contain message text, room or display names, Matrix IDs, tokens, URL queries or file names (`src/app/bug-reports/error-reporting/scrub.ts`). The reporter is a chunk of its own, loaded only when this key is set, and each device can switch reports off in Settings > About (on by default). Unset, nothing is loaded or sent. Each report is posted as an envelope to the collector's envelope endpoint (`/api/<project id>/envelope/`), with the public key in the `X-Sentry-Auth` header and never in an address. |
| `errorReporting.tunnel`      | string (path) | none                 | A path on the client's own origin, such as `/errors/envelope`, that the client's server forwards to the collector's envelope endpoint. Set, reports go there instead of to the collector: privacy blocklists (EasyPrivacy in uBlock Origin, Brave Shields, AdGuard) drop requests to error collectors, but not to the app's own origin. A value on another origin counts as unset. The server must forward the body, its `Content-Type` and the `X-Sentry-Auth` header to one fixed collector and project; see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `errorReporting.environment` | string        | the page's host name | The `environment` of every report, such as `lab` or `production`, so test hosts and previews stay apart from the deployment in the collector.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Without a tunnel the client posts to the collector's origin, which needs a CORS preflight for the `X-Sentry-Auth` header (GlitchTip allows it), and those reports cannot outlive the page. Reports that do not reach the collector are counted: the first of a page load logs one `[error-reports]` warning on the console, and the next report that gets through carries each failure as a `report` breadcrumb. For nginx, a tunnel for project 1 of `https://errors.example.org` looks like this; the address is fixed, so the tunnel relays nothing else, and the collector checks the key against that project:

```nginx
location = /errors/envelope {
  if ($request_method != POST) { return 405; }
  client_max_body_size 64k;
  client_body_buffer_size 64k;
  # Resolved per request, so nginx starts while the collector's name does not resolve.
  # 127.0.0.11 is Docker's DNS on user-defined networks; elsewhere use the host's resolver.
  resolver 127.0.0.11 ipv6=off valid=60s;
  set $collector https://errors.example.org;
  proxy_pass $collector/api/1/envelope/;
  # Only the body, its type and the key go on: no cookies, addresses or other headers.
  proxy_pass_request_headers off;
  proxy_set_header Content-Type $content_type;
  proxy_set_header X-Sentry-Auth $http_x_sentry_auth;
  proxy_ssl_server_name on;
  proxy_ssl_verify on;
  # The default depth of 1 rejects chains through a cross-signed root, as Let's Encrypt's are now.
  proxy_ssl_verify_depth 3;
  proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
  proxy_hide_header Set-Cookie;
  proxy_connect_timeout 5s;
  proxy_read_timeout 15s;
}
```

### Push notifications (iOS app)

Read only by the iOS app. Push stays off unless `enabled` is `true`, `appId` is set and `gatewayUrl` is an HTTPS URL. The values go into the Matrix pusher the app registers with the homeserver.

Every push carries the notification category `MINDROOM_EVENT` (`aps.category` in the pusher's `default_payload`), for which the Apple Watch app shows its own notification when watchOS forwards a push from the iPhone. The watch reads the pushed event with its own account, so a push for another account of the iPhone shows what the watch's account sees of that thread and offers only what that account may do there.

Each account's pusher also puts the account's random tag on the device into its pushes (`mindroom_account` in the pusher's `default_payload`, which Sygnal merges into each push). Tapping a push of a signed-in account that is not the active one makes that account active and opens the message there. An account's pusher gets the tag the next time the account is active in the app. A tapped push opens its message as a page opened from outside the app: the back chevron of the thread it opens leads to the thread's room, not to the page the app was left on.

| Key                          | Type               | Default                                        | Effect                                                                                             |
| ---------------------------- | ------------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `push.ios.enabled`           | boolean            | `false`                                        | Turns push on.                                                                                     |
| `push.ios.appId`             | string             | none                                           | The pusher's `app_id`, as the push gateway knows the app.                                          |
| `push.ios.gatewayUrl`        | string (HTTPS URL) | none                                           | The push gateway's notify URL (pusher `data.url`).                                                 |
| `push.ios.appDisplayName`    | string             | `MindRoom iOS`                                 | The pusher's `app_display_name`; also the title of `event_id_only` notifications.                  |
| `push.ios.deviceDisplayName` | string             | `MindRoom iOS`                                 | The pusher's `device_display_name`.                                                                |
| `push.ios.profileTag`        | string             | a random tag per account, stored on the device | The pusher's `profile_tag`.                                                                        |
| `push.ios.append`            | boolean            | `true`                                         | The pusher's `append`.                                                                             |
| `push.ios.format`            | `"full"` or other  | `event_id_only`                                | `"full"` requests event content. Otherwise, `event_id_only` omits content and shows "New message". |
| `push.ios.lang`              | string             | the app language                               | The pusher's `lang`.                                                                               |

Publishing a Cloudflare Access advert does not change push behavior on a fresh Chat install: the app does not discover it. The override applies only if Chat already has a saved policy for the homeserver. In that case, `"push": false` hides the push switch and blocks registration; otherwise new or updated pushers use `event_id_only` even when configured for `"full"`.

Before moving a homeserver behind Access, remove its existing full-format pushers that point to a public gateway. Removing them does not stop a client without a saved policy from registering in `full` again. For app builds you control, configure `event_id_only` or disable push explicitly.

### Push notifications (Android app)

Android reads `push.android`, not `push.ios`. It uses Firebase Cloud Messaging (FCM). Before building, put a Firebase `google-services.json` for the Android application ID (`com.mindroom_ai.app` for MindRoom Chat) in `android/app/`. Without Firebase configured in the build, the app does not register or show the Android Push Notifications switch in Settings. See [Native shells](development.md#native-shells).

Matching the Android package name is not enough. If you build against your own Firebase project, the gateway app selected by `push.android.appId` must send through that same project. Set `push.android.appId` and `push.android.gatewayUrl` to the app and HTTPS endpoint you configured for it.

The shipped `config/mindroom.json` enables Android push with app ID `com.mindroom_ai.app`, the MindRoom gateway and `"format": "full"`. The defaults below apply when keys are missing from your configuration.

| Key                              | Type               | Default                                        | Effect                                                                                          |
| -------------------------------- | ------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `push.android.enabled`           | boolean            | `false`                                        | Turns push on when the app ID, gateway and Firebase build configuration are in place.           |
| `push.android.appId`             | string             | none                                           | The pusher's `app_id`, as the push gateway knows the app.                                       |
| `push.android.gatewayUrl`        | string (HTTPS URL) | none                                           | The push gateway's notify URL (pusher `data.url`).                                              |
| `push.android.appDisplayName`    | string             | `MindRoom Android`                             | The pusher's `app_display_name`.                                                                |
| `push.android.deviceDisplayName` | string             | `MindRoom Android`                             | The pusher's `device_display_name`.                                                             |
| `push.android.profileTag`        | string             | a random tag per account, stored on the device | The pusher's `profile_tag`.                                                                     |
| `push.android.append`            | boolean            | `true`                                         | The pusher's `append`.                                                                          |
| `push.android.format`            | `"full"` or other  | `event_id_only`                                | `"full"` requests event content. Other values request `event_id_only`, without message content. |
| `push.android.lang`              | string             | the app language                               | The pusher's `lang`.                                                                            |

The [saved Cloudflare Access override](#push-notifications-ios-app) applies to Android push as well.

## runtime-config.js

`index.html` loads `/runtime-config.js` and then `/authentication-recovery.js` before the app. The built `runtime-config.js` (from `src/boot/runtimeConfig.ts`) sets each global below only when it is not set yet, so a deployment prepends its own assignments to the file, as the Docker start script does. `scripts/serve.py` instead answers with a script of its own that sets only the first two.

| Global                                                        | Default | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `window.__APP_BASE_PATH__`                                    | `"/"`   | Base path of the router and of the app's own URLs. Sub-paths do not work with the current build, whose asset URLs and `config.json` request start at `/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `window.__ENABLE_SERVICE_WORKER__`                            | `true`  | Anything but `true` or the string `"true"` registers no service worker. The web app then has no offline start, and it loads media from the unauthenticated media endpoints. It also skips the check for new deployments, which only installs the new build's service worker for the next start; without a service worker each start loads the app from the server.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `window.__SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__` | `[]`    | Up to 8 root-relative paths (each with everything under it) that the service worker sends to the network instead of answering with the app. `/connections`, `/mcp` and `/reports`, which a MindRoom backend serves on a shared origin, are always excluded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `window.__AUTHENTICATION_RECOVERY_CONFIG__`                   | `null`  | For a deployment behind an authenticating proxy: `{probeUrl, navigationUrl?, timeoutMs?}`. The client requests `probeUrl` at start, every minute, and when the window regains focus, becomes visible or comes back online. `204` means the proxy session holds; `401` or a redirect means it expired, and the client removes its service worker and navigates to `navigationUrl` (default: the current page) so the proxy can sign the person in, at most once per tab session. The **Sign in again** button on the configuration error screen does the same. Both URLs must be on the app's origin, root-relative or absolute. `timeoutMs` is 1000 to 30000 (default 5000). An invalid value turns recovery off; with `null`, **Sign in again** reloads the current page. |

### Docker start script

`docker/entrypoint.d/99-runtime-config.sh` writes `/usr/share/nginx/html/runtime-config.js` at container start, then appends the build's own `runtime-config.js` from `/opt/mindroom/runtime-config.js`:

| Variable                                     | Default | Sets                                                                                                  |
| -------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `APP_BASE_PATH`                              | `/`     | `__APP_BASE_PATH__`                                                                                   |
| `APP_ENABLE_SERVICE_WORKER`                  | `true`  | `__ENABLE_SERVICE_WORKER__`: `true` for `1`, `true`, `TRUE`, `yes`, `YES`, `on` or `ON`, else `false` |
| `APP_AUTHENTICATION_RECOVERY_PROBE_URL`      | none    | `__AUTHENTICATION_RECOVERY_CONFIG__.probeUrl`; without it the config is `null`                        |
| `APP_AUTHENTICATION_RECOVERY_NAVIGATION_URL` | none    | `__AUTHENTICATION_RECOVERY_CONFIG__.navigationUrl`                                                    |

`scripts/serve.py` reads `APP_BASE_PATH` and `APP_ENABLE_SERVICE_WORKER` too (the latter in any letter case), and takes its port as the first argument (default 8090).

## Build-time variables

| Variable                    | Read by                                                                        | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MINDROOM_BUILD_VERSION`    | `scripts/build-version.mjs`                                                    | Build version in `version.json` and the service worker URL. Otherwise `GITHUB_SHA`, then the checked-out Git commit, else `source-` and a digest of the files the build is made from. A build with client plugins (`MINDROOM_CLIENT_PLUGINS`) adds `-plugins-` and a digest of their files to it, and cuts a longer version short to keep the whole within the 128 characters pages accept.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MINDROOM_RELEASE_VERSION`  | `scripts/build-version.mjs`                                                    | Release name shown in Settings > About and in `version.json`. Otherwise the nearest release tag `vYYYY.M.N` as `git describe` names it (`v2026.11.3`, or `v2026.11.3-4-g1a2b3c4` four commits later), else `v<package version>`. A build from `git archive` has no tags to describe: pass the name in. iOS builds pass the app's version (`docs/ios-release.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MINDROOM_CLIENT_PLUGINS`   | `scripts/client-plugins.mjs`, `scripts/build-version.mjs`, `vitest.config.ts`  | Client plugins to build in: their directories, absolute and comma-separated, each with its own installed `node_modules` and a `package.json` that declares the plugin ([`client-plugins.md`](client-plugins.md)). The build fails, naming the directory, when one has no readable `package.json`, no `version` or no `mindroomClientPlugin` declaration, an id that is not kebab-case or that another listed plugin has, an `apiVersion` (the client SDK version the plugin needs) that is not a whole number from 1 or that is newer than the build's SDK (`CLIENT_PLUGIN_API_VERSION`), naming the plugin, or an entry that does not exist, a build module (`build`) that does not exist, lies outside its directory or whose default export is not a Vite plugin or an array of them, or whose Vite plugins have a hook or property other than `name`, `enforce`, `apply`, `resolveId`, `load` and `transform`, naming the plugin and the hook, or a symbolic link in its `public/` directory, and, naming the package too, when a plugin lists a package the app shares with plugins under `dependencies`. A plugin's `public/` directory ships under `public/plugins/<id>/` ([`client-plugins.md`](client-plugins.md#public-files)). Unset, no plugin code ships, but `just build`, `npm run build:ios` (the iOS and Mac apps), `npm run build:android`, and the image build take the plugins `bundled-plugins.txt` pins (`scripts/bundled-plugins.mjs`, [`deployment.md`](deployment.md#build)); set empty, they build none. The unit tests (`just test`) also run the listed plugins' tests, with the hooks of their build modules, and with `MINDROOM_CLIENT_PLUGIN_TESTS_ONLY=1` only those ([`client-plugins.md`](client-plugins.md#tests)). The notices the build ships (`public/licenses/`) also list each plugin's installed production packages, from its `package-lock.json` (the build fails for a plugin that installed packages without one), and `just license-check` with the same variable also checks every package installed in each plugin's directory. The build version (`MINDROOM_BUILD_VERSION`) covers the plugins: each one's files in the listed order, without any `node_modules` (its lockfile stands for them), `.git` or `.mindroom-chat` (the app linked in, which the version names already) in it, so a rebuild that changes only files in plugin directories offers open apps the update. Code a plugin takes from outside its directory, such as a linked package or a lockfile higher up, is not covered. The image build takes it as a build argument, for directories inside the build stage: `--build-arg MINDROOM_CLIENT_PLUGINS=/src/plugins/example` for a plugin the build context holds at `plugins/example`. |
| `MINDROOM_COMPUTER_API_URL` | `scripts/ios-client-config.mjs` (`npm run build:ios`, `npm run build:android`) | Written into the iOS and Android bundles' `mindroom.computers.apiUrl`. An empty value leaves it unset, so the app uses the origin the room's agents publish; it does not turn computers off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

`npm run build:ios` and `npm run build:android` both run `scripts/build.sh` and write `dist/config.json` from `config/mindroom.json` with `config/mindroom.ios.json` merged over it: objects merge key by key, and any other value replaces the base one. The shipped overlay also turns canvas libraries on.

### Development and test variables

The e2e scripts set these; they are listed so their effect is not a surprise.

| Variable                                                      | Effect                                                                                                                                                                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MINDROOM_E2E_PROVISIONING_URL`                               | The dev and preview servers answer `/config.json` with `config/mindroom.json` whose `sidebar.mindRoomProvisioningUrl` is this origin (Playwright sets it to the app's own origin, where the specs stub the service). |
| `E2E_APP_PORT`, `E2E_MATRIX_PORT`                             | App and homeserver ports of an end-to-end slot (`scripts/e2e-slot.sh`). A slot's dev server keeps its own Vite cache.                                                                                                |
| `E2E_NO_WATCH`                                                | `1` makes the dev server serve files as they were at its start.                                                                                                                                                      |
| `E2E_PORT`, `E2E_SERVER_COMMAND`, `E2E_REUSE_EXISTING_SERVER` | Override Playwright's app port, server command, and whether it reuses a server already listening (`playwright.config.ts`).                                                                                           |
| `E2E_SNAPSHOT_ROOT`, `E2E_MAX_CONCURRENT`                     | Where slot snapshots, builds and run tokens live, and how many slot runs go at once ([`development.md`](development.md#end-to-end-specs)).                                                                           |

The variables the specs themselves read are listed at the top of `e2e/global-setup.ts`.

## Homeserver well-known

The client reads these keys from the homeserver's `/.well-known/matrix/client`:

| Key                              | Effect                                                                                                                                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `m.homeserver.base_url`          | The client-server API base URL. Without a well-known (404), the address typed or configured is used as the base URL.                                                                                                                                                          |
| `org.matrix.msc4143.rtc_foci`    | The first `livekit` entry's `livekit_service_url` is the MatrixRTC service for calls. The client reads it from `https://<server name>/.well-known/matrix/client` first, then asks the homeserver's `/rtc/transports`, then reads the well-known at the homeserver's base URL. |
| `io.mindroom.bug_reports.admins` | Matrix user IDs that receive bug reports.                                                                                                                                                                                                                                     |
| `io.mindroom.emoji.room`         | Alias or ID of the room that holds the server's shared custom emoji.                                                                                                                                                                                                          |

## Search downloaded history

**Keywords** is on by default and adds downloaded messages and thread titles to **Find anything** without sending them or your query to an embedding provider.
Choose **Off** in **Settings > Storage & offline** to turn it off; ordinary title and server search still work.
On **All**, titles from downloaded history can fill free places under **Threads** when they reorder the typed words or shorten a word to at least three letters (four for a one-word search).
A history title that matches the typed phrase stays under **Messages** unless it is already listed under **Threads**.
**Messages** combines server and downloaded hits, keeps one row per message, and ranks a phrase above the same words in a different order.
Put a phrase in straight or curly double quotes to require the complete phrase in **Find anything** and **Message Search**.
Below **See all results**, **Related** shows the closest matches by meaning, skipping results already listed above it.
Quoted searches do not show **Related**.
Use the room's offline download to include older events that are not on the device yet.
Messages already saved in the device's cache are searchable while you are joined to the room.
When a saved encrypted message has no key on this device, indexing asks the homeserver's key backup for it, as Chat's background download already does.

When you have not chosen a search mode, **Keywords + meaning** turns on automatically if a fresh site `config.json` names an HTTPS MindRoom server in `mindroom.computers.apiUrl` or `mindroom.computers.trustedApiUrls` and that server has recall enabled and is available under your **Computer service URL** setting.
Native apps use their bundled config.
Without fresh site config, Chat does not turn meaning search on automatically.
Before turning on automatically, meaning search reserves a little local storage so you can turn it off, and stays off if that reservation fails.
The site config is loaded at startup, so an open tab learns of a server withdrawn from the file on its next start.
**Find anything** shows which server is in use until you dismiss the notice and lets you turn off meaning search, which keeps **Keywords** selected across reloads and removes the stored meaning-search vectors.
You can also see the automatic server and change the search mode in **Settings > Storage & offline**.

On other sites, **Find anything** can offer **Turn on** when an agent in a joined room advertises an HTTPS server with a recall hint and the site and your **Computer service URL** setting allow Chat to use that server.
The hint is not trusted and does not cause a request to the server.
One tap tests and approves that host even if you close **Find anything** while the test is running.
Dismissing either notice hides it for this account on this device.
The connection test sends fixed sample text only.
When meaning search is on, Chat sends eligible downloaded and future message and title text, including unencrypted direct messages, and search queries to the provider.
Encrypted room content is never sent, and a provider can charge for processing.

A MindRoom server must offer recall at its authenticated HTTPS origin.
Its operator configures embedding access, the model and the provider destination.
Chat pins the server's signature and vector width and does not follow redirects or fall back to Matrix HTTP or a different host.
Automatic and one-tap setup try instance-wide access first and, if denied, try up to three joined rooms in which agents advertise that exact origin.
In the full settings form, you can choose the access room yourself.
Chat uses the access room for admission only, not the room where a result was found, and stops using it if the room or agent is no longer available.
For a **Custom OpenAI-compatible endpoint**, enter the complete embeddings URL, model and any literal prefixes the model expects.
The endpoint must accept `POST` with `model`, `input`, `encoding_format: "float"` and optional `dimensions`, and return an indexed float vector for each input.
The endpoint must use browser-trusted HTTPS, except for HTTP loopback where supported by the web browser.
A cross-origin endpoint must permit the Chat origin through CORS, including `Content-Type` and, if you enter a key, `Authorization`.
Browser local-network and mixed-content policies still apply, and redirects are not followed.
A custom access key is only held in memory, so a keyed provider must be tested and approved again after reopening the app.

Changing an approved destination or model requires new consent.
If the model changes on an automatically selected server, Chat can discard vectors from the old model and retest on that same site-named origin once before the next start.
If meaning search fails, keyword search continues without silently resending text to another provider.
