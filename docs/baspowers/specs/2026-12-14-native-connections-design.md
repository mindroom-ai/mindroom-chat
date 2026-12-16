# Native Connections in Chat

## One workspace, two hosts

Chat embeds MindRoom's personal Connections workspace for agents and tools, model accounts, Agent Keys, contacts and external apps. Reusing the UI keeps consent, restrictions and eligibility consistent with the standalone portal. Chat owns navigation, server choice, theming and opening the browser. The standalone host keeps cookie sign-in, dashboard links and popup consent. There is no iframe, runtime code download or duplicate feature. See the [package notes](../../dev/connections-package.md) for the build boundary and [Configuration](../../configuration.md#connections-in-chat) for user and operator instructions.

## Routes and browser handoff

- Chat opens `/manage-connections/?view=…` without a browser handoff. **Back to chat** uses Chat history, not a URL supplied by the caller.
- Web Chat handles `?intent=signin` without a `view` as browser sign-in and still recognizes a bare legacy `/connections` that reaches Chat, even without a referrer. A legacy `/connections/?view=…` link that reaches Chat redirects to the workspace. On a shared origin, `/connections` and its descendants belong to the backend. See [deployment routing](../../deployment.md#serve).
- Browser handoff keeps the same-tab form and the backend-owned report return cookie. An explicit `server` hint preselects only an exact operator-trusted or personally saved origin; an unmatched hint must not trigger automatic sign-in elsewhere. Legacy unhinted browser handoff may use an unambiguous discovered origin with OpenID binding. In-app Connections never trusts discovery alone.
- Known query-free standalone links, including `/connections/apps`, `/connections/models` and `/connections/#agent-<name>`, can open the corresponding view in Chat for a trusted server. Personal connect/reset actions and MCP consent retain their browser flows.

## Authority and provider consent

Chat exchanges audience-bound Matrix OpenID for an origin-bound personal Connections token, sent as `Authorization: MindRoom-Connections <token>`, not as a portal cookie or a generic client session. A safe read can retry once after a `401` with the `MindRoom-Connections` challenge, never after an unrelated `Bearer` challenge. The selected server and signed-in account scope the workspace and its pending work. A switch discards pending results and drafts without retrying mutations. The backend still decides which sections, agents and actions are available. The token grants no dashboard or report access.

The personal Connections token and return-code flow ship together. Earlier backend releases offer the standalone portal via **Open in Browser**, not a return code to enter in Chat.

For provider OAuth started in Chat, the browser callback issues a short-lived, one-use return code. Only the original Chat flow can redeem it under the same account and server, with permissions checked again before storing credentials. When Chat, the server and the callback share an origin, and Chat and the callback are in the same browser, a channel specific to the active flow can deliver that code. Keep a copyable code for native Chat, different browsers or origins, and blocked or failed delivery. Neither path needs an opener, a polling endpoint or an app callback URL. Model account device codes and standalone consent keep their separate flows.

## Finding and managing access

Open Agents & tools directly at every width. Show the selected account and server once. Keep the five available sections within reach using a side list on wide layouts and a compact section picker on narrow ones. Retain Back to chat, the browser option and the unavailable-section recovery paths.

Group by agent on a first visit. Remember an explicit switch to **By service** or **By agent** locally for that Matrix account and backend origin. An explicit agent link takes precedence for the visit without writing a preference. Searching by agent, provider or tool keeps the chosen grouping. Do not persist search, pending sign-in or account details. A storage failure cannot block the page.

Both views show the same grants. Each action names its agent and service and respects service-specific sharing and management rights. A shared account must explain who can act as that account before sign-in. Show eligible grouped sign-in before individual actions, and make existing verified issues easy to find. The server must independently check that the eligible services match exactly the group displayed in Chat before it starts a grouped sign-in. If the lists differ, use individual service actions instead. Neither filtering nor a shared provider name changes a grant's scope. Disconnect previews identify known dependent tools and account uses. Keep command reuse a separate decision.

After opening the browser, let people hide the prompt and resume it in the current workspace, or cancel explicitly. Do not confuse delivery with success, silently replace a pending sign-in, or retry a mutation automatically. Check connection status before trying again. Show partial grants, expiry and uncertain outcomes. Leaving the initiating scope discards pending work.
