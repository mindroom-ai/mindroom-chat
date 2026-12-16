# My Codex accounts implementation plan

**Goal:** Compare private, tagged Codex activity with each login’s observed quota in Usage & Limits, even without an administrator snapshot.

**Spec:** The backend design record `docs/dev/2026-12-15-codex-account-spend-design.md` owns the shared contract and rationale.

**Architecture:** Keep private account reads in the signed-in client and selected server lifetime, not in the shared provider controller. Feed account data into the usage view from a layer that can own authenticated transport selection. Use existing UI primitives and localized labels.

## Contract and review focus

`GET /api/client/codex-usage/available` returns support only. Only the visible page loads `GET /api/client/codex-usage` for the chosen server. Both use normal authenticated client HTTP, including encrypted Matrix HTTP. Never infer personal use from shared model totals, merge server data or retain a previous session’s report. Keep missing, incomplete and zero amounts distinct. A rolling seven-day UTC breakdown can span two partial days at its edges. Show API-equivalent estimates, not bills. A reconnect can change who owns a quota while historical activity still belongs to the connection.

## Delivery

- [ ] Pin the backend’s fictional example in `src/app/usage/__fixtures__/codexAccountUsage.json` and test parsing, missing evidence, non-admin navigation, unsupported servers, server changes and stale replies.
- [ ] Verify failures first with targeted Vitest runs. Cover the exact GET allowlist, shared capability discovery and bounded retries without triggering a report read from the sidebar.
- [ ] Reuse trusted account-wide transport candidates and keep the selected server visible. Compose the private section separately from organization data. Reuse `QuotaBar`, localized numbers, theme tokens and accessible expandable detail.
- [ ] Test how changing observations, moving resets and old readings affect the projection; show when quota was last observed and label UTC days.
- [ ] Verify strict types, lint, localization parity, production CSS build and browser behavior on wide and narrow screens, in both themes.
