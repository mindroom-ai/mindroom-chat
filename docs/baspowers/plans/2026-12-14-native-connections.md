# Native Connections Implementation Plan

> **For agentic workers:** Implement task-by-task using the skill named in Execution. Steps use checkbox syntax.

**Execution:** baspowers:subagent-driven-development. Separate owners for API authority, shared feature, packaging and Chat integration.

**Goal:** Make every personal Connections task available inside Chat as well as in the standalone browser portal.

**Architecture:** MindRoom supplies one React feature at a fixed build revision. Hosts provide navigation, theme, direct requests and provider authorization. Backend handlers retain ownership of access decisions.

**Tech Stack:** React 19, TypeScript, Vite, Vitest, Playwright, FastAPI, pytest.

**Spec:** [Native Connections](../specs/2026-12-14-native-connections-design.md)

## Global Constraints

No runtime frontend downloads, iframe, second implementation, Matrix transport of credentials, inferred account associations, or changes to dashboard access. Preserve existing sign-in flows. Use invented test data only.

## Review Focus

1. Older links have no referrer or intent marker. A report must still get back to its exact backend page.
2. Requests finishing after a server or user switch cannot change the new account's state.
3. A restricted or missing capability must not leave a clickable management surface behind.
4. A pending challenge for one account must not replace or complete a different challenge.
5. A cold build outside a git checkout must include the same feature as development without changing unrelated Chat styles.

### 1. Establish the build and routing contract

- [ ] Test `src/app/connections/ConnectionsPage.test.tsx` with bare, sign-in and in-app view URLs. Assert `expect(handOff).not.toHaveBeenCalled()` for an explicit in-app view. In MindRoom, pin sign-in URL and report landing behavior in `tests/api/test_connections_signin.py` and the report publishing tests.
- [ ] Exercise the real React entry from `frontend/src/connections` through a lazy import in a disposable Chat build. Confirm a scoped host supplies the backend origin, request function and navigation without assuming the document belongs to MindRoom. Check both hosts render a real component, not a duplicate fixture.
- [ ] Verify with `just test src/app/connections`, `bun run test:unit src/connections`, a clean `npm ci` and `npx vite build`. Check plugin-disabled and native build paths. Commit build and route decisions before expanding the surface.

### 2. Connect the authenticated API

- [ ] Test the existing route families in `tests/api/` with an allowed account, wrong user, expired proof, disabled sign-in and denied origin. Assert the browser session, dashboard and protected report behavior stays unchanged.
- [ ] Extend only Connections API authentication, CORS and mutation checks in `src/mindroom/api/`. Use existing verification and policy functions. Consume the scoped transport from `src/app/connections/` with trusted discovery and cancellation. Do not submit a credential to a location obtained from an arbitrary link.
- [ ] Exercise a real read and change against throwaway responses and a switch while pending. Run focused `pytest -n 0 --no-cov` and Chat Vitest tests, then commit.

### 3. Present one feature in both hosts

- [ ] Add interaction tests beside `Connections`, `ModelAccounts`, `EgressCredentials`, `Contacts` and `ConnectedClients` in `frontend/src/connections/`. Cover a hidden section, grouped consent, two independent sign-ins, explicit account reuse and rules, editing a contact request before acceptance, and MCP selection and revocation.
- [ ] Adapt existing components and request callers to the host contract. Keep the standalone `main.tsx` entry and existing path and fragment targets; add responsive navigation, capability-aware summaries, and external provider return handling.
- [ ] Run `bun run test:unit`, `bun run type-check`, `bun run lint`, and `bun run build` in `frontend/`. Check both themes and narrow layout. Commit the shared feature and pin the verified revision in Chat.

### 4. Integrate Chat navigation

- [ ] Test rail visibility, Settings search on bundled platforms, picker and trusted contextual links, Back and switching servers. Use `src/app/settings/railButtons.ts`, `src/app/preferences/settingsRegistry.ts`, `src/app/settings/pages/AgentSettingsPages.tsx`, `src/app/models/ModelPicker.tsx` and `src/app/connections/AgentConnectLinks.tsx` as owners. Preserve saved preferences and locale parity.
- [ ] Render the feature from `ConnectionsRoute.tsx` using the existing signed-in shell, identity and trusted server selector. Keep Settings styling independent. Exercise the user journeys with Playwright under `e2e/`.
- [ ] Run `just check`, release build and bundle checks. Verify standalone and Chat against the same throwaway backend, including cross-version handoff. Commit source and evidence-backed documentation. Review and simplify both branches together before publishing screenshots and verification results.
