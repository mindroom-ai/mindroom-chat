# Thread List Continuity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**.
> Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development, because a lost invalidation can hide a message even when every timing check improves.

**Goal:** Remove navigation-caused rediscovery of unchanged standalone messages on All Threads and compatible Space returns without moving the work to startup or a hidden list.

**Architecture:** Keep accepted per-room discovery with its existing owner for the signed-in client, with source-owned change evidence and explicit misses.
The screen requests and subscribes to results, and the existing checkpoint still validates SDK rows and rereads durable facts.

**Tech Stack:** TypeScript, React Activity, Jotai, matrix-js-sdk, IndexedDB, Vitest, Playwright and synthetic GKE `chat-e2e` sessions.

**Spec:** `docs/baspowers/specs/2026-12-31-thread-list-continuity-design.md`, titled “Thread lists that survive closing the screen”.

## Global Constraints

- Implement against `bdf9ccada1` without changing the separate search work in #2125.
- Prefer existing current values and producer revisions to duplicate listeners, using targeted Room signals only where the SDK cannot prove continuity.
- Accept scans only after commit, keep cold and passive policy intact, and refresh catalogue metadata in the same activation batch instead of triggering an extra reveal merge.
- Use one implementation branch with milestone commits and one full-diff review for Tasks 1 to 4, not separate releases for scaffolding and proof.
- Use Node `^24.15.0 || >=26`, existing dependencies and domain layers, no new storage format, no barrel files and no new general-purpose store.
- Preserve the 5,000-root saved restore window, eligible anchors, all live coverage, quiet and offline rooms, the single compatible Space first page and encrypted-pointer-only persistence.
- No skipping the ordinary saved read, loosening redaction or write fences, changing Compact, Outside or sidebar authority, or retaining extra SDK reply graphs.
- Keep existing debounce semantics for active bursts, but invalidate before the 150 ms wait and never lose unprocessed work on departure.
- Do not add background polling or full-list work, raw customer data, personal-device measurements or lab access.
- Before future performance experiments, record a bounded budget, matching controls, a whole-journey success criterion and a stop rule for that run.

## Review Focus

1. A new top-level message in an empty room or its first reply arrives with no list present, and the first actionable list has one correct card (Tasks 1, 3 and 4).
2. A user leaves during a debounce or an SDK object changes without a normal timeline event, and the old result must not be accepted (Tasks 1 to 3).
3. A run expires during suspension or the same optimistic tag changes twice and rolls back, and the current badge and filters must win (Tasks 1 and 3).
4. A competing write, redaction, leave, account switch or cache clear races a delayed read, and no revoked content may be displayed or saved again (Tasks 2 to 4).
5. A changed room has no saved fallback card, or a user scrolls or presses during revalidation, and neither a partial merge nor late restoration may move the target (Tasks 3 and 4).

---

## File and interface map

Paths below are relative to `src/app/` unless prefixed by `docs/`, `e2e/` or `src/test/`.
Run commands from the repository root.

| Seam | Change |
| --- | --- |
| `threads/cross-room/threadSignalsReader.ts`, `threads/cross-room/useCrossRoomThreadIndex.ts` | Reuse continuous event producers, supplement missing invalidations at the mutation source rather than creating a second listener graph. |
| `threads/tags/threadTagPending.ts`, `matrix/seenThreadRoots.ts`, `event-store/threads/threadRecord.ts` | Expose only missing value or revision reads and share the existing room-source decisions. |
| `threads/all/standaloneThreadEntries.ts` | Own retained results, validation, deadlines, fresh scans, reuse and eviction. |
| `threads/all/useAllThreadsRooms.ts` | Adapt active scope and visible subscriptions to that owner, including a render-safe peek and a commit-time recheck. |
| `threads/all/useAllThreadsController.ts`, `threads/all/useAllThreadsCheckpoint.ts` | Gate a pending warm input before the expensive merge, without changing durable restoration or write authority. |
| `threads/__tests__/featureOwnership.architecture.test.ts`, `docs/architecture.md` | Encode and explain the data boundary. |
| `e2e/threads/all-threads-warm-return.live.spec.ts` | Add a synthetic warm navigation journey alongside the cold-reopen spec. |

## Task 1: Prove freshness before skipping any scans

**Interfaces:** Add `getPendingThreadTagsVersion(room: Room): number` over the same state as `usePendingThreadTagsVersion`.
Expose `getSeenThreadRootsVersion(userId: string, roomId: string): number` in `matrix/seenThreadRoots.ts` from the same changes that drive `onSeenThreadRootsChange`, including pruning and storage updates while no list is visible.
Clear account-specific state on sign-out and never retain an unbounded history of removed roots.
In `standaloneThreadEntries.ts` define `StandaloneEvidence` with named source groups `timeline`, `thread`, `reads`, `metadata`, `workflow`, `authority` and `clock`.
Use `readStandaloneEvidence(room: Room, userId: string, now: number): StandaloneEvidence | undefined` and `canReuseStandalone(before: StandaloneEvidence, after: StandaloneEvidence): boolean` inside the discovery boundary.
An undefined read is a miss, never a generation equal to another undefined read.

- [ ] In new `threads/all/standaloneThreadEntries.test.ts` write `closed mutations invalidate or match a fresh room` using `satisfies Record<keyof StandaloneEvidence, readonly MutationCase[]>`, where each case names a real mutation and expected changed fact.
- [ ] For every case take the original result, remove view listeners, apply the mutation, and compare with a forced fresh scan at the same frozen clock.

```ts
expect(casesForSource.length).toBeGreaterThan(0);
expect(freshFacts).toEqual(expectedFacts);
if (reuseAllowed) expect(previousFacts).toEqual(freshFacts);
if (requiresRevocation) expect(reuseAllowed).toBe(false);
```

- [ ] Include insertion into an empty room, reply promotion, listing completion, an off-index edit, local echo confirmation and failure, an in-place redaction with no `RoomEvent.Redaction`, replacement, late decryption, reset and a gap.
- [ ] Include receipt hydration, seen-root pruning and storage changes, same-key pending tag writes and rollback, pins, jobs, run replay, schedule and run expiry, a backwards clock, global trust with zero subscribers, a changed role and an unchanged roster replay.
- [ ] Run `just test src/app/threads/all/standaloneThreadEntries.test.ts src/app/threads/cross-room/threadSignalsReader.test.ts` and confirm failure on unsupported evidence, not fixture setup.
- [ ] Trace the reads from `compactThreadRootData.ts`, `crossRoomThreadIndex.ts` and `threadRecord.ts` back to their producers, including `roomThreadListIsListed`, pending replies, bundled edits, agent trust and current receipt state.
- [ ] Reuse `getThreadSignalChangeReader` initialized outside render and distinguish a continuous producer from a view-only counter or the index's single previous batch.
- [ ] For any uncovered producer, add a cheap source revision or make the affected room ineligible for reuse, including a pending local echo without a stable activity timestamp.
- [ ] Derive the earliest applicable deadline from `roomActiveRuns(room).nextExpiryTs` and `getRoomThreadSchedules(room).nextExpiryTs`, leaving other presentation deadlines in their current owners.
- [ ] Assert that checking a clean room does not iterate its events, perform a `findEventById` loop, build rows or decrypt content, and that unrelated rooms stay valid after a scoped mutation.
- [ ] Rerun the focused tests and require every mutation case to pass with the ordinary scanner still enabled.
- [ ] Commit `Define the evidence required to reuse standalone discovery` with the source tests.

## Task 2: Give the discovery owner a session lifetime

**Interfaces:** In `standaloneThreadEntries.ts` keep `scanStandaloneThreadEntries` as the test oracle with no external production caller.
Add `peekStandaloneRoom(room: Room, userId: string, now: number): StandaloneRoomEntries | undefined` and `reconcileStandaloneRoom(room: Room, userId: string, now: number, onRoot: (event: MatrixEvent) => void): StandaloneRoomEntries | undefined`.
Use `invalidateStandaloneRoom(room: Room): void` for explicit producer invalidation where existing versions cannot carry it.
Use `room.client` plus the active account generation and exact Room identity, not the room ID alone.
A fresh but uncacheable scan is usable for the current valid demand, while an obsolete scan is not.
Keep a non-content marker of prior accepted demand in the client generation so a warm miss is distinguishable from first use even after invalidating the last retained room.
Use the existing compatible checkpoint visit for durable placement, not that marker.

- [ ] Add `shares one accepted room but never crosses a session`, `a miss is not an empty result` and `invalidated during scan is never acknowledged` to `standaloneThreadEntries.test.ts`.

```ts
expect(peekBeforeDemand).toBeUndefined();
expect(acceptedEmpty?.entries).toEqual([]);
expect(secondConsumerResult).toBe(firstConsumerResult);
expect(peekAfterRevocation).toBeUndefined();
expect(acceptedAfterRacingChange).not.toBe(obsoleteResult);
```

- [ ] Run `just test src/app/threads/all/standaloneThreadEntries.test.ts` and verify the missing ownership behavior fails.
- [ ] Store at most one accepted snapshot per exact Room under a lazy client generation with weak keys and explicit revocation hooks, reusing `matrix/client/closeClient.ts` for client teardown.
- [ ] Ensure room leave, replacement, loss of trust or visibility, an applicable removal, encryption scrub, engine change or cache clear drops incompatible results even while covered, using existing producer hooks and the cache invalidation boundary.
- [ ] Capture evidence before and after a named scan and do not install the result if a newer change or revocation arrived during the scan.
- [ ] Preserve row objects by stable key and existing equivalence, but publish fresh evidence on a real invalidation even when row objects compare equal.
- [ ] Keep no detached events or view callbacks in the retained collection, and pass audit candidates only to the current activation for post-commit decryption.
- [ ] Rerun the owner tests plus `just test src/app/threads/all/allThreadsModel.test.ts src/app/threads/all/allThreadsCheckpointParticipation.test.ts` and require correct ordered rows, cleanup and no new scans on a clean second request.
- [ ] Commit `Retain validated standalone results for the active client` without changing screen behavior yet.

## Task 3: Make both screen lifecycles consume the same contract

**Interfaces:** Keep `useAllThreadsRooms(scope, passive, { indexOnly })` and its current catalogue outputs.
Add `discoveryPending: boolean` for a warm activation lacking a complete live input, separate from a cold catalogue, `standalonesReady` and durable `ready`.
Pass it through `useAllThreadsController` to `useAllThreadsCheckpoint` so a pending input cannot become a merge baseline, discovery write, empty count or positioned list.
Use `nextExpiryTs` instead of the schedule-only field in the result, active timer and tests.

- [ ] Extend `threads/all/useAllThreadsRooms.test.tsx` and the existing 200-room, 6,000-row fixture in `threads/all/useAllThreadsCheckpoint.test.tsx` with `unchanged warm return`, `leave before debounce`, `mutate before subscribe`, `several batches while absent` and `one changed room without a saved row`.
- [ ] Exercise both true unmount and React Activity disconnection in addition to passive mode, Strict Mode replay, an abandoned render, two simultaneous scopes and repeated immediate reentry.

```ts
expect(clean.scannedRooms).toEqual([]);
expect(clean.rediscoveryBuilds).toBe(0);
expect(clean.partialWarmMerges).toBe(0);
expect(clean.durableReads).toBeGreaterThan(0);
expect(oneChange.scannedRooms).toEqual([changedRoomId]);
expect(covered.discoveryScans + covered.discoveryDecrypts).toBe(0);
expect(firstActionable.orderedKeys).toEqual(reference.orderedKeys);
```

- [ ] Count actual timeline iteration and calls to the row builder at the source rather than spying only on a same-module function export.
- [ ] Run `just test src/app/threads/all/useAllThreadsRooms.test.tsx src/app/threads/all/useAllThreadsCheckpoint.test.tsx` and reproduce the all-room reveal and the desktop missing-then-present pass.
- [ ] Replace disposable discovery state with a complete pure peek on warm activation, followed by subscription and recheck in the commit phase before exposing actionable warm results.
- [ ] Keep hook order stable, guard both `mergeMultiRoomThreadEntries` and the checkpoint merge while `discoveryPending`, and avoid recording a pending state as a published predecessor or scheduling a write from it.
- [ ] Assert that a clean warm hit never flashes a loading surface, that newly demanded cold Space rooms keep their existing restoration policy, and that a real warm miss cannot expose a fabricated empty list.
- [ ] For misses reconcile only affected rooms and publish the batch once, without running the expensive merge on a partial input or suppressing ordinary cold discovery.
- [ ] Fence the recheck and any delayed completion by current activation, client, engine, membership, room, lease and evidence, retrying under fresh demand rather than committing stale work.
- [ ] Delete the unconditional all-room reveal invalidation but preserve metadata and catalogue refresh for renamed rooms, changed DM classification and parent aliases.
- [ ] Invalidate before deferring work, keep decryption in a visible effect, recheck deadlines on reveal and leave the index-only bypass, receipt and encryption handling intact.
- [ ] In `useAllThreadsCheckpoint.test.tsx` add delayed competing writes, lease loss during hydration, older edits and removals, a leave and rejoin with the same ID and a switch between clients, asserting no revoked row or stale write in any commit.
- [ ] Verify global All first, then enable compatible Space reuse through this same path only after testing a live stub, promotion, paging, filtered encrypted coverage, scope removal, selection under a held press and a distinct Space return.
- [ ] In `threads/__tests__/featureOwnership.architecture.test.ts` use `src/test/architecture.ts` to restrict raw discovery, disallow timeline enumeration in list screens and prevent direct React, DOM, route or scroll dependencies in the discovery owner.
- [ ] Record reviewed stateful builder dependencies beside the typed evidence cases and require a corresponding mutation test when a new dependency is introduced.
- [ ] Document the navigation rule in `docs/architecture.md` under “Reopening thread lists”.
- [ ] Run `just test src/app/threads/all src/app/threads/__tests__/featureOwnership.architecture.test.ts src/app/threads/cross-room src/app/shell/AllThreadsStage.test.tsx` and require the work assertions and existing restoration tests to pass.
- [ ] Commit `Reconcile thread discovery on demand across screen lifetimes` with the regression guards.

## Task 4: Prove the journey, not just the Back timestamp

**Interfaces:** Add `e2e/threads/all-threads-warm-return.live.spec.ts` using the synthetic users, real Matrix operations and restoration techniques of `e2e/threads/all-threads-cold-reopen.live.spec.ts`.
Keep deterministic count assertions in Vitest and use test-only instrumentation for browser work counts, with instrumentation disabled in paired timing runs.

- [ ] Write `returns to the correct target without rediscovering quiet rooms` and `a changing room does not move a pressed card` with checks at the first actionable frame and after the final read and drain.

```ts
expect(first.targetHit && first.anchorStable).toBe(true);
expect(first.visibleKeys).toEqual(expectedVisibleKeys);
expect(settled.orderedFacts).toEqual(freshReference.orderedFacts);
expect(settled.revokedKeys).toEqual([]);
expect(afterTakeover.anchor).toEqual(userChosenAnchor);
```

- [ ] Run the same test-only harness on the unmodified baseline first to confirm the counter detects repeated scans and that a deliberately stale test input fails the correctness oracle.
- [ ] Compare first-frame content against information available locally at that frame, and require storage-only changes by the completion of a read that includes them, not before the transaction.
- [ ] Exercise desktop 1280 by 864 and touch 402 by 864 with a small account and the original 236-room, 5,000-saved, 2,808-live, 40-reply shape, plus separate Space and encrypted cases.
- [ ] Compare zero, one, several and globally changed rooms, a disconnected interval, an expiry, a cross-context write with no notification and an immediate reopen before pending work drains.
- [ ] Gate zero clean rediscovery and no extra partial-input pass only after listings and pending writes settle, and report cold, first Back and genuine invalidations separately.
- [ ] Run `just strict`, `just typecheck`, `just lint`, `just test` and `just build` on the exact revision, then run `just e2e e2e/threads/all-threads-cold-reopen.live.spec.ts e2e/threads/all-threads-warm-return.live.spec.ts e2e/spaces/space-threads.spec.ts` on an isolated GKE `chat-e2e` stack with that workspace.
- [ ] Require actual executed tests with no missing-homeserver skips, and keep the instrumented runs separate from timings.
- [ ] Compare fresh matching baseline and candidate sessions in two blocks with reversed ordering, measuring real press to three stable hit-testable frames, startup, open, hidden CPU, first and repeated Back, immediate reopen, full-trip renderer task time, post-return drain and retained heap.
- [ ] Report discovery events, row builds, validation visits, merge passes, storage completions, filters and renders separately, including any work after the timing window.
- [ ] Reject a correctness mismatch, a repeatable shift of work into another phase, unbounded retention or a win that disappears on the whole journey, and never use a noisy wall-clock cutoff as the CI assertion.
- [ ] Commit `Exercise warm thread returns across navigation lifecycles` only with reproducible evidence, then review the full branch before considering publication.

## Stop and recovery

If a dependency cannot certify reuse, leave that room on the fresh path and record the precise miss reason.
If that makes the intended large-account path ineffective, stop and reconsider the data boundary rather than hiding the work or weakening validation.
A single force-miss at the discovery boundary returns to authoritative scans without a data migration.

Only after the independent search change settles and measurements attribute significant residual work to unchanged durable publication should a follow-up change `allThreadsRoomSnapshot.include()` to report semantic change and conditionally suppress `refreshWindow()`.
That follow-up must check retained edits, facts, removals, conflicts, event windows, placement, paging, leases and encrypted coverage, keeping the read, pending wakeups and first-read completion even on equality.
Do not cache the complete merged list unless a later comparison justifies its cost and proves equivalence across multiple disconnected batches and silent SDK mutations.
