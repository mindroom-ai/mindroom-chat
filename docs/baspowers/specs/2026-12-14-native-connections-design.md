# Native Connections in Chat

## One workspace, two hosts

Chat embeds MindRoom's personal Connections workspace for agents and tools, model accounts, Agent Keys, contacts and external apps. Reusing the UI keeps consent, restrictions and eligibility consistent with the standalone portal. Chat owns navigation, server choice, theming and opening the browser. The standalone host keeps cookie sign-in, dashboard links and popup consent. There is no iframe, runtime code download or duplicate feature. See the [package notes](../../dev/connections-package.md) for the build boundary and [Configuration](../../configuration.md#connections-in-chat) for user and operator instructions.

## Routes and browser handoff

- Chat opens `/manage-connections/?view=…` without a browser handoff. **Back to chat** uses Chat history, not a URL supplied by the caller.
- Web Chat handles `?intent=signin` without a `view` as browser sign-in and still recognizes a bare legacy `/connections` that reaches Chat, even without a referrer. A legacy `/connections/?view=…` link that reaches Chat redirects to the workspace. On a shared origin, `/connections` and its descendants belong to the backend. See [deployment routing](../../deployment.md#serve).
- Browser handoff keeps the same-tab form and the backend-owned report return cookie. An explicit `server` hint preselects only an exact operator-trusted or personally saved origin; an unmatched hint must not trigger automatic sign-in elsewhere. Legacy unhinted browser handoff may use an unambiguous discovered origin with OpenID binding. In-app Connections never trusts discovery alone.
- Known standalone section links can open the corresponding view in Chat for a trusted server. Personal connect/reset actions and MCP consent retain their browser flows.

## Authority and provider consent

Chat uses a dedicated, origin-bound Connections bearer obtained with audience-bound Matrix OpenID, not portal cookies, a generic client session, or Matrix transport for credentials. The selected server and signed-in account scope the workspace and its pending work. A switch discards pending results and drafts without retrying mutations. The backend still decides which sections, agents and actions are available. The bearer grants no dashboard or report access.

For provider OAuth started in Chat, the browser callback shows a short-lived, one-use return code. Only the original Chat flow can redeem it under the same account and server, with permissions checked again before storing credentials. This avoids an opener dependency or app callback URL. Model account device codes and standalone consent keep their separate flows.
