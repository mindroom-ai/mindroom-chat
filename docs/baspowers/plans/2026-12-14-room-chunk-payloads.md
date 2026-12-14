# Room Chunk Payloads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development to independently verify durable data ownership.

**Goal:** Make one chunk transaction visible in code without simulated saves.

**Architecture:** Private preparation feeds both existing immediate writers and the chunk writer. Only the latter owns the batched commit and subsequent verification.

**Tech Stack:** TypeScript, Matrix JS SDK, IndexedDB, Vitest, Playwright.

**Spec:** [Room chunk payloads](../specs/2026-12-14-room-chunk-payloads-design.md)

## Global Constraints

No schema, key, transaction-count, retry or SDK changes. Paths relative to `src/app/event-store/cache`.

## Review Focus

- A negative tail observation must preserve a proven tail.
- A root count does not prove a thread start.
- A repaired target cannot take the downloaded page cursor.
- Revocation or a failed save must not publish titles.
- A durable batch must not warm a view; interactive pagination still must.

---

### Task 1: Room evidence only

- [ ] In `eventRepository.test.ts` pin the real projection with seed warming and the root count. Check `expect(beforeTokenForEarliest).toBeUndefined()` and `expect(snapshotComplete).toBeUndefined()`. Exercise positive and negative tail observations through chunks. Run `npx vitest run eventRepository.test liveWriteQueue` before refactoring.
- [ ] In `eventRepository.ts` change `persistThreadCacheFromRoomEventsSnapshot` to return `void`. Delete the unused evidence options, result type and `getRoomDerivedThreadSnapshotState` in `threadCacheSnapshot.ts` with its synthetic test in `threadCacheSnapshot.test.ts`. Preserve the root fallback and `roomTailLoaded ? true : undefined`.
- [ ] Rerun the tests with `threadCacheSnapshot` and commit when green.

### Task 2: Direct payloads

- [ ] Extend `eventRepository.chunkSummaries.test.ts` or the adjacent repository tests: on rejected commit, `expect(published).toHaveLength(0)`; a successful chunk verifies titles once, touches no seed and preserves anchors. Run `npx vitest run eventRepository cacheStoreBatch threadSummaryPersistence`; confirm existing behavior and isolate any redundant seed work.
- [ ] In `eventRepository.ts` share grouping and preparation of existing room/thread payloads. Do not recalculate serialized rows. Retain early invalidations, scoped direct saves and attachment owners. Replace fake saves, summary interception and deferred handoff with one `saveRoomChunkToCacheCommitted` promise. Await success before verification; omit empty title groups.
- [ ] Repeat the targeted tests plus `npx vitest run src/app/event-store src/app/threads/open`. Check revoked writes, cursor repair, encryption and architecture assertions. Commit on green and verify cache reload and offline open in Playwright.
