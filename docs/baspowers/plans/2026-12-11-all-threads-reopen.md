# All threads cold reopen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development, one coupled vertical task. Persistence, reconciliation and the cold-open test must agree on what is safe to display.

**Goal:** Reopen the last usable global list before network discovery, with interactive cards and no reconstruction jumps.

**Architecture:** Use a disposable room-keyed checkpoint under the existing session cache, plus a text-free view location. Feed the existing merge/filter pipeline rather than a second UI or a synthetic global index. Restore visible events first and let the shared listing owner refresh recent pages broadly before history.

**Tech Stack:** TypeScript, React, Jotai, Matrix JS SDK, IndexedDB, Vitest, Playwright.

**Spec:** [Cold reopen](../specs/2026-12-11-all-threads-reopen.md)

## Global Constraints

- Global All threads only. No change to shell readiness or splash. No new dependency, concurrency increase, full SDK replay, or separate authoritative index.
- Existing cache session, room clear, lease, event redaction and encryption rules apply. Never cache decrypted content, including derived text, in encrypted rooms.
- Use synthetic accounts and messages only. Preserve offline and partial refresh behavior without delaying the live fallback on cache failure.

## Review Focus

- A short saved sync, failed list and subsequent restart must not shrink a good checkpoint.
- A redaction, leave, ignore, cache clear or encryption change must beat a pending save or restore.
- A standalone root promoted to a thread must appear exactly once, and live changes can decrease counts.
- A deep grouped anchor and its visible labels should survive reopening and a tap/Back without scroll correction fighting the user.
- Shared pagination must continue for an open room even if the global consumer pauses or leaves.

### Task 1: Deliver one cache-first global list

**Files and interfaces:** `src/app/event-store/cache/db/` owns versioned room facts and bulk reads (prefer `readMetaRecords` and existing room-scoped write leases where suitable); expose through the existing repository boundary. `src/app/threads/all/` owns the adapter between cached facts and `CrossRoomThreadIndexEntry`, view position, and the hook used by `useAllThreadsController.ts` before trigger overlays. `src/app/threads/page/useJoinedRoomThreadLists.ts` owns global demand; `src/app/event-store/threads/roomThreadList.ts` retains shared pagination. Reuse `src/app/threads/overview/useRoomThreadList.ts` revision-aware root persistence and SDK helpers for the visible window. Keep tests adjacent plus `e2e/threads/all-threads-cold-reopen.live.spec.ts`.

- [ ] Start with a failing phone test: warm grouped results, close the page, reopen in the same storage with Matrix traffic held. Compare `expect(first.keys).toEqual(warm.keys)` and `expect(first.count).toBe(warm.count)` plus visible card text, section counts and anchor offset; record transitions, not just eventual success. Tap and return while offline. Release unchanged traffic, then change a thread. Run on the original revision first.
- [ ] Test and implement bulk restore and coalesced checkpoint updates. Validate schema and identity, separate indexed and standalone provenance, use the existing catalogue bound and actual viewport rather than a fixed card cut-off. Pin interrupted refresh, missing storage, stale leases, event removal, encryption transition and encrypted marker absence in cache tests. Commit the cache boundary.
- [ ] Test and implement view restoration and handoff. Use current room and filter owners; keep richer cached evidence while a live fact is unknown, and relinquish it on authoritative replacement or removal. Exercise a failed room, standalone promotion, cleared metadata, true decreases and ignore changes. Preserve the actual anchor on scroll, hydrate visible real events and profiles first, and do not claim list or history completeness from local data. Commit the integrated view.
- [ ] Exercise first-page scheduling with multiple long rooms and a concurrent single-room subscriber. Reuse existing loader and continuation tokens, interaction yields and cancellation. Commit the scheduling change and the cold-open regression.
- [ ] Run targeted Vitest suites for cache, All threads, joined lists, cross-room index and shared paging, typecheck and lint. Re-run the phone test on final code against disposable Matrix, capture paired screenshots and report first-frame counts, movement, and offline/online behavior. Review the full branch as one change.
