# Connections navigation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development for the shared interface, consent boundary and pinned consumer.

**Goal:** Start with the agent, make services easy to find and let a person finish a browser sign-in without losing their place.

**Architecture:** The shared package owns grouping, section navigation and one scoped consent prompt. Chat keeps routing, trusted origin selection and the package pin. MindRoom checks every permission and owns return codes.

**Tech Stack:** React, TypeScript, Radix, Vitest, Playwright, FastAPI.

**Spec:** [Native Connections in Chat](../specs/2026-12-14-native-connections-design.md)

## Global constraints

Keep `/manage-connections/`, portal and protected report links, all five capability-filtered sections, standalone OAuth, device login and explicit Agent Keys reuse. Never persist credentials or pending work in browser storage. Scope the one grouping choice to Matrix user and backend. Do not guess agents or reuse permissions across services.

## Review focus

- A linked agent after a service-first visit is visible without changing the next ordinary visit.
- Blocked storage and a different account or server cannot inherit a previous choice.
- A shared and a personal grant for one provider remain separately actionable when filtered.
- Switching to a phone layout while waiting for approval preserves the original consent.
- Missing, late or repeated browser returns cannot trigger a second exchange.

### Task 1: Shared access directory

**Files:** MindRoom `frontend/src/connections/{AgentsPanel,AgentTable,AgentTools,ConnectionServiceRows,ConsentGroupConnect}.tsx`, their tests and adjacent presentation helpers.

**Interfaces:** `AgentsPanel` accepts `preferenceScope?: string` in the embedded host. Group existing catalog entries using the agent name and provider, never the display label. Keep one owner of each action.

- [ ] Test first visit, explicit switches and remount, a linked agent, blocked storage, search in both views, per-service rights and the grouped action.
- [ ] Run `bun run test:unit src/connections/AgentTable` before and after implementing the shared directory, then run the Connections suite. Verify that changing a filter does not change the target of a grant.
- [ ] Commit the directory and its tests together.

### Task 2: Responsive workspace

**Files:** MindRoom `frontend/src/connections/ConnectionsWorkspace.tsx`, its tests and scoped package styles.

**Interfaces:** Map overview to Agents & tools. Pass `JSON.stringify([backendOrigin, identity.matrix_user_id])` as the directory preference scope. Keep the host navigation callbacks.

- [ ] Test opening on a phone, choosing sections, unavailable sections, keyboard focus, resize during consent and Back.
- [ ] Run `bun run test:unit src/connections/ConnectionsWorkspace` before and after removing the separate phone landing page and redundant headings.
- [ ] Commit the responsive workspace and tests.

### Task 3: Finish browser sign-in

**Files:** MindRoom `frontend/src/connections/ConnectionsConsent.tsx`, `connectionsHost.ts`, `src/mindroom/api/oauth.py`, related helpers and tests including `tests/api/test_connections_api_session.py`.

**Interfaces:** Reuse the authenticated `POST /api/connections/oauth/complete` with `provider`, `flow_id`, `completion_secret` and `receipt`. Only deliver a receipt automatically within the same origin, browser and active flow. Keep the manual path.

- [ ] Test hiding and resuming, deliberate cancel, duplicate receipt, partial result, scope change, absent channel and different origin. Keep callback-only requests free of credential writes.
- [ ] Run `bun run test:unit src/connections/ConnectionsConsent` and `uv run pytest tests/api/test_connections_api_session.py -n 0 --no-cov` red then green. Check that the existing standalone flow still works.
- [ ] Commit scoped consent, return delivery and documentation together.

### Task 4: Pinned Chat integration

**Files:** `vendor/connections/`, `package.json`, `package-lock.json`, `e2e/connections/packagedWorkspace.spec.ts`, `e2e/contract/agent-connections.spec.ts` and `docs/configuration.md`.

**Interfaces:** Consume the [reproducible package](../../dev/connections-package.md) without a runtime fetch or a second navigation preference.

- [x] Extend the packaged browser test for direct entry on phone and desktop, grouping after reload, search and section navigation. Verify failure against the old pin.
- [ ] Compare two builds of the committed source, refresh the pin and lock, and verify the clean installation, consumer checks, browser tests and live contract.
- [ ] Commit the pin, browser coverage and instructions. Inspect light and dark screenshots on desktop and phone.
