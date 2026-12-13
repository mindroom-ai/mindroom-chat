# Shared thread summary index implementation plan

**Goal:** Share discoveries without whole-room writes. Restore Space and All threads from shared evidence before sync. Keep Compact on its room event cache.

**Architecture:** Keep history and titles in their existing stores. Resolve sources before rendering and update indexed rows by root. Restore eligible room pages and visible anchors without pruning other discoveries.

**Tech Stack:** TypeScript, React, Matrix JS SDK, IndexedDB, Vitest and Playwright.

**Spec:** `docs/baspowers/specs/2026-12-13-thread-summary-index-design.md`

## Global Constraints

- Keep the global cold selection at 5,000 distinct cards, visible anchors first. Do not trim room history.
- No persisted decrypted presentation, trust decisions or filter results. Detached events stay local to a view.
- Preserve version 2 offline data, current event loading, cache revocation, session isolation and failure fallback.
- Limit the entire change to at most 150 additional formatted runtime lines net. No new dependencies.

## Review Focus

1. A stale row survives but a durable edit removal exists. It cannot supply preview text.
2. A newer readable edit clears a reply only through history. Old text must disappear from rendering and search.
3. A detached root loses its edit. Stored fallback text cannot bring it back.
4. Another view saves a subset after a newer save. Neither the winner nor unrelated roots may disappear.
5. Old offline data, deep anchors and new discoveries must coexist across an upgrade, room removal and encryption changes.

---

### Task 1: Bound durable removal checks

**Files:** `src/app/event-store/cache/db/{cacheStoreAllThreads,cacheStoreMeta,cacheStoreSchema}.ts` and `cacheStoreAllThreads.test.ts` in that directory.

**Interfaces:** Preserve `loadAllThreadsCheckpoint(sessionId, roomIds)` and `saveAllThreadsFacts(lease, facts, canWrite?)`. Reuse `buildRedactedRelationMetaKey` and existing point checks within the caller's transaction.

- [ ] Seed current and stale versions in neighboring rooms. Check `expect(stale.presentation?.preview).toBeUndefined()` after reopen and verify the neighbor is unchanged. Assert a sparse batch no longer reads one marker per referenced ID. With more markers than candidates, assert the key read has a candidate-derived bound and still catches a late match.
- [ ] Run `npx vitest run src/app/event-store/cache/db/cacheStoreAllThreads.test.ts` and confirm the request assertion fails on the old implementation.
- [ ] Use a single room prefix range for batches. On overflow fall back to candidate lookups. Keep in-memory removals, abort handling, normalization and encrypted pointer scrubbing. Do not change unrelated event reads for this optimization.
- [ ] Rerun the same suite and check sparse and dense request counts in native IndexedDB. Expect no stale previews or cross-room reads. Commit the optimization and tests.

### Task 2: Choose the revision before choosing preview text

**Files:** `src/app/event-store/threads/{threadRevision,threadPresentation,threadRecord,compactThreadRootData}.ts`, `src/app/threads/overview/{threadOverviewCacheHydration,threadOverviewCacheMetadata,useThreadIndex,threadIndexRecords}.ts`, `src/app/threads/{cross-room/crossRoomThreadIndex,all/allThreadsCheckpointModel}.ts` and their callers. Tests: `threadOverviewCacheHydration.revisions.test.tsx`, `threadOverviewCacheMetadata.test.ts`, `threadRecord.test.ts` and `useAllThreadsCheckpoint.test.tsx` beside the corresponding owners.

**Interfaces:** Reuse `resolveThreadRevision` and `ThreadSource` for event ID, edit revision, sender and optional text. History reports observations, not strings selected by a second resolver. Preserve the distinction between no observation and a winning source with no preview.

- [ ] Exercise a detached root losing its edit and a newer history-only edit to `---` clearing an existing reply. Check `expect(winner.edit?.eventId).toBe('$clear')` and `expect(winner.text).toBeUndefined()`. Assert stale content is not searchable or rendered through a plugin. Include the reverse arrival order and unreadable encrypted input.
- [ ] Run `npx vitest run src/app/threads/overview src/app/event-store/threads src/app/threads/all` with the focused files first. Confirm the stale or missing revision on the old path.
- [ ] Replace competing timestamp/body maps and fallback selection with source-bearing updates and the shared resolver. Keep legitimate history reads, pending write handling, decryption, receipts, streaming completion and SDK adoption. Adapt callers including search and plugin inputs where they bypass the winner.
- [ ] Rerun those tests plus cross-room and bootstrap consumers. Verify the two arrival orders agree, with real history paths exercised. Commit the consolidation and tests.

### Task 3: Replace the checkpoint arrays and share the index

**Files:** `src/app/event-store/cache/db/{cacheStoreDb,cacheStoreSchema,cacheStoreAllThreads,cacheStoreEvents,cacheStoreLedger,cacheEviction,cacheEvictionPlanner}.ts`, `src/app/event-store/cache/eventRepository.ts`, `src/app/event-store/engine/syncEngine.ts`, `src/app/threads/all/{allThreadsRoomSnapshot,allThreadsCheckpointModel,allThreadsCheckpointWindow,useAllThreadsCheckpoint,useAllThreadsController,useAllThreadsRooms}.ts`, `src/app/threads/overview/{useThreadIndex,useRoomThreadList}.ts` and view callers. Tests: `cacheStoreAllThreads.test.ts`, `db/__tests__/{cacheStoreLedger,cacheEviction}.test.ts`, `useAllThreadsCheckpoint.test.tsx`, `useRoomThreadList.cache.test.tsx`, `e2e/threads/all-threads-cold-reopen.live.spec.ts`.

**Interfaces:** Keep the event repository as the cache boundary. Read eligible room pages and anchors into room-keyed facts. Replace full-array saves with changes keyed by root carrying prior and next evidence, returning stored winners on conflict. Keep position outside the summary data and use Task 2's sources.

- [ ] Reopen an old database with a deep saved anchor before sync. Visit each view as the only source of discoveries, including an offscreen root and a standalone message. Assert that Space and All restore their eligible entries without fabricating SDK threads. Check the existing event-cache path back into Compact. Verify `expect(globalKeys.size).toBe(5000)` and that an older room key is still loadable. Cover stale subset writes, dependent redaction, leave, clear, encryption, quota failure and byte accounting.
- [ ] Run `npx vitest run src/app/event-store/cache src/app/threads` and confirm missing cross-view facts and whole-room work on the old path.
- [ ] Add room/activity and event-owner indexed access in the session database. Preserve the old location and convert old facts without a raw history scan. Replace whole-room comparison, pruning and rewrites with changed-root writes and scoped removal in the same transactions as their owners. Use existing storage accounting and range cleanup. Test the store before wiring views.
- [ ] Use the shared reader only for Space and All. Keep Compact on its ordinary records, signals, filters and room-history paging. Compact and Space publish server listings and standalone root discoveries without importing partial pages, replayed unsigned bundles or derived writers. Test Space with a replay and with a prior confirmed row. Keep its live entries and signals intact. Check that viewport hydration and listing omissions do not write back, a cached standalone can be discovered and a redacted reply is subtracted once on first publication. Leave ordinary live refresh to All. Verify trusted relay attribution survives a newer untrusted claim. Keep real sync, complete evidence and observed removals. Remove inferred reply exclusions.
- [ ] Exercise real SDK listing and cache restore in both orders. Check against main for a bare root followed by a lower count, a finished answer before a newer title, a bundled root plus a newer download, writer backfill after a decrease and a survivor edit behind a stale extension. Compare each view with its own baseline, not an assumption that offline details must match across views. Reopen Space and All without a live thread and inspect stored evidence.
- [ ] Test a standalone promoted by a later Compact listing, a newer root edit and a subsequent listing that cannot replace an indexed winner. Freeze timers and verify newly discovered listings reach storage before page exit while follow-up updates still coalesce. Check quick close on a disposable server without waiting for storage or changing the first-frame assertions.
- [ ] Verify both suites, `just strict`, `just typecheck`, `just lint`, `just test` and the live cold-reopen spec on a disposable server. Measure actual operations for 5,000 and 20,000 roots, 50 rooms of 100 and sparse eligibility. Check one updated root has constant row work, a child removal visits only owners, and returning to a saved anchor works. Commit tested changes in coherent steps, then review the combined formatted delta.
