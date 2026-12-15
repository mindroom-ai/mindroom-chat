# Thread viewport ownership implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development. One integrated task because the session port, opening guards and input handoff must change together.

**Goal:** Keep the latest reply visible through staged loading unless the reader takes control.

**Architecture:** Navigation supplies the opening choice to the existing viewport owner. Data supplies rows. Physical scrolling stays with the timeline and virtualizer.

**Tech Stack:** TypeScript, React, TanStack Virtual, Vitest, Playwright.

**Spec:** `docs/baspowers/specs/2026-12-15-thread-viewport-owner-design.md`

## Global Constraints

Never grant opening permission from data or geometry. Do not queue pixel offsets for later replay. Keep room, focus, reader anchor and live growth behavior outside this handoff intact.

## Review Focus

- A warm open can finish before any pending render.
- A press can end without scrolling or another render after history arrives.
- Selection, disclosure and keyboard focus may claim position without movement.
- A delayed callback can outlive a visit, even when returning to the same thread.
- Native motion can continue after contact ends, even with zero accumulated adjustment.

### Task 1: Transfer the complete thread opening decision

**Files:** `src/app/timeline/{bottomFollowOwner,roomTimelineScroll,roomFocusScrollController,timelineLiveEnd,threadBackPaginationController,useThreadPrependViewport}.ts`, `src/app/timeline/{ThreadTimeline,TimelineViewport}.tsx`, `src/app/threads/open/{threadSessionTypes,useThreadSession,threadOpenCacheFirst,threadOpenSdkBootstrap}.ts`, `src/app/event-store/threads/threadRenderUtils.ts`, their callers and colocated tests. Browser coverage in `e2e/threads/thread-staged-history-and-follow.spec.ts` or a focused sibling using the same helpers.

**Interfaces:** Consume the current route and the existing owner's cancellation revision. Replace `requestLatestPin()` and `pinThreadToBottomOnOpen()` with no data-side command. Read opening eligibility from the viewport owner synchronously, distinct from physical write safety and eligibility for subsequent live arrivals.

- [ ] In `timelineScrollLedgerController.threadEndAnchor.test.tsx`, hold a message press across row growth. Assert no opposing write during the press, then `scrollTop` at the real end after release without another data change. Contrast with selection, scrolling away and a superseding target. Run `just test src/app/timeline/timelineScrollLedgerController.threadEndAnchor.test.tsx` on the baseline and verify the missing catch-up fails.
- [ ] Exercise a warm open, A to B to A and accepted versus rejected backward requests with the actual owner and lifecycle. Keep assertions for true edge versus near edge and ordinary growth versus matching frames. Gate browser hydration, compare a header action and press with a reader scrolling away, and assert the visible rows after layout.
- [ ] Establish the choice once per committed visit. Remove opening commands in the SDK, cache and session and the suppression flag in pagination. Replace the pending-or-pinned latch and obsolete props, fixtures and callback assertions. Keep data readiness only where it has a data consumer.
- [ ] Distinguish neutral activation, temporary interruption and takeover in capture. Recheck the current visit and motion safety before placement and at rest. Verify that a real gesture or new target wins, including when motion outlasts touch. Remove superseded opening decisions rather than maintaining parallel paths.
- [ ] Run `just test src/app/timeline src/app/threads/open src/app/event-store/threads/threadRenderUtils.test.ts`, both browser engines on the affected specs, `just typecheck`, `just strict` and `just lint`. Require passing checks and no stale references to the removed port. Commit the completed handoff with its tests.
