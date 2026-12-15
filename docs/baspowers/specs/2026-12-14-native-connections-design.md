# Native Connections in Chat

## Goal

A person signed into Chat should be able to manage everything the standalone Connections portal offers, without leaving the app except to authenticate with a provider. A standalone browser, including one sent to sign in from a protected report, must continue to work. Neither host grants access: MindRoom decides which agents, accounts, tools, and operations the current user may see or change.

## One implementation, two hosts

Keep the feature in MindRoom's frontend. Extract the current Connections components behind a small React entry point, not a separate copy in Chat. The standalone host owns cookie sign-in, page URLs, notices, dashboard links, and browser popups. Chat supplies its shell, current theme, trusted server choice, links and back navigation, system-browser integration, and direct HTTP requests. It never loads a server's UI at runtime. An iframe would capture navigation and need cross-site cookies. A second implementation would split consent, restrictions, and identity handling across products.

Both hosts use React 19. Chat builds its lazy route from a public, immutable revision of MindRoom, independently of optional client plugins. Prove the clean install and production build with no sibling checkout before committing to the packaging boundary. Include native, container, test and dev builds, lockfile/cache behavior and licensing. Isolate portal styles, resets, popovers, and assets from Chat; use one React runtime. Keep dashboard-only ownership and standalone boot code out of the imported entry.

## Routes and trust

The existing Chat `/connections` address also signs the browser into a backend. New sign-in links mark this intent explicitly, without tokens or report details. Old Chat can ignore the marker. New Chat must still honor unmarked old sign-in links, including links without a referrer. In-app navigation carries an explicit view on the same route; it must not redirect into a browser. Preserve the same-tab form handoff and backend-owned report return cookie. Never infer authority from a URL. Match any server hint against current trusted origins, and show a choice instead of guessing among multiple servers. Keep existing standalone paths, fragments, personal connect/reset links, and safe fallbacks for unsupported deployments.

Bind each Chat view, request, authorization and pending edit to the active Matrix client and trusted server. A switch drops drafts, codes, caches and outstanding results. Recheck authority before dispatch; never replay a mutation for a new subject. Use a direct HTTP-only, non-cookie transport for Chat. Preserve Connections origin policy, sign-in off switch, audience requirements, user checks and per-operation permissions. A client session for other features must not automatically convey Connections, dashboard, OAuth administration, or report access. Do not route credentials over Matrix. Keep external consent outside native web views, and verify completion against the initiating backend and account.

## Interaction

Use a full page like Usage, with a configurable rail button, searchable Settings shortcut even on native, Agents & servers entry, model picker shortcut and contextual links back to the relevant agent or account. Back returns to the previous conversation. Desktop uses a distinct section rail, compact signed-in identity and server strip, and themed inset cards. Narrow windows use an overview and navigable details, not a compressed tab bar. Support keyboard navigation, zoom, dark and light palettes, and readable pending, unavailable, and retry states.

- **Agents & tools:** search, inspect per-agent services and scopes, connect, reconnect and remove with personal, shared or grouped consent as applicable.
- **Model accounts:** show server-supplied model associations, plan, usage and reset information when available. Keep named sign-in, copy, cancel, refresh and disconnect independent. Never infer a slot from a label or position.
- **Agent Keys:** preserve explicit account reuse, secret entry, limits, service and repository rules, validation, removal and request history.
- **Contacts:** inspect requests, review or edit rules and tools, accept, decline and manage contacts.
- **External apps:** provide setup using the selected backend, MCP selection and connected-client revocation. Reflect real capabilities rather than offering unavailable actions.

## Evidence

First run a packaged component inside Chat with invented responses, and test explicit and legacy browser handoff, protected reports, and scoped API access. Then exercise real components and a throwaway client and backend with invented accounts and stub providers. Verify normal, denied, switched, expired and unavailable states; compare desktop and phone, light and dark. No provider account, production system, or deployment is needed. Ship one independently reviewable change per repository and verify the final pinned pair before release.
