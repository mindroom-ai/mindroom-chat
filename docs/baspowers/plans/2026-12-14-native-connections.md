# Native Connections verification plan

The [design record](../specs/2026-12-14-native-connections-design.md) describes the two hosts. The PR integrates the shared workspace in Chat and keeps its route separate from the standalone portal.

Earlier proofs covered reproducible packaging, a clean Chat install, browser rendering in development and production, scoped API reads and writes, and legacy browser sign-in. Those proofs preceded the full workspace pin and shared-origin routing changes; they are not a verification of the final pair.

## Final-pair checks

- [ ] Check [package and consumer gates](../../dev/connections-package.md#check-the-consumer) on the final pin. Run Chat and backend regression gates and the Chat bundle budget check.
- [ ] Verify workspace reload and **Back to chat** on shared and split origins. Check legacy unmarked sign-in on split origins, the new handoff on shared origins, and protected report return and MCP consent in both setups. See [deployment routing](../../deployment.md#serve).
- [ ] With a disposable backend and stub providers, exercise all five sections, including grouped or partial consent, independent model sign-ins, key reuse and restrictions, contact approval and app revocation. Cover missing capabilities, denied actions, unmatched server hints, scope switches, expired codes and browser fallback on an older backend.
- [ ] Check the workspace in desktop and narrow layouts, light and dark, and verify the bundled app's browser handoff and return-code flow. Use invented data only.
