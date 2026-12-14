# Thread Reader Handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development for independent review of timing-sensitive changes.

**Goal:** Remove disused handoffs between thread opening, reader input and older pages.

**Architecture:** The session reads available seeds, live-end releases the reader, and the pager accepts one backward request. The viewport implements the DOM port after constructing the ledger.

**Tech Stack:** React, TypeScript, Matrix JS SDK, TanStack Virtual, Vitest, Playwright.

**Spec:** [Thread reader handoff](../specs/2026-12-14-thread-reader-handoff-design.md)

## Global Constraints

No new state machine, cache, dependency or SDK patch. Keep the session DOM-free, preserve hook phases and the 600 ms first-paint cap. Paths relative to `src/app` unless noted.

## Review Focus

- First and repeated gestures block late opens; a fresh request remains valid.
- A prepend without prior input still cancels following.
- Replacing a thread during a page cannot release the new page.
- A seed can grow during deferred start, but a held cold tail must not repaint twice.
- An old prewarm finishing after reset cannot claim or clear the next job.

---

### Task 1: One cancellation per accepted takeover

- [ ] In `timeline/roomFocusScrollController.behaviour.test.tsx` and `timeline/timelineScrollLedgerController.threadEndAnchor.test.tsx`, compose actual release and notification. Characterize suppression, first interaction, stale requests and a later valid pin. Observe two cancellations on main; require `expect(cancelScroll).toHaveBeenCalledTimes(1)` per accepted takeover.
- [ ] Run `npx vitest run roomFocusScrollController.behaviour threadEndAnchor`; confirm only the duplicate-work assertion fails.
- [ ] In `timeline/{timelineLiveEnd,roomTimelineScroll}.ts` and `timeline/{TimelineViewport,ThreadTimeline}.tsx` require the supplied live-end owner, reduce the notification to suppression and first-reader bookkeeping, and remove `onThreadTakeover`. Keep actual prepend cancellation.
- [ ] Rerun the tests and `npx vitest run src/app/timeline`; commit the release change when green.

### Task 2: Bind one actual history request

- [ ] In `threads/open/{threadPagination,threadSession}.test.tsx` check independent prepend, old completion after replacement and a forward gap recovered by the session. `expect(oldCommit).toBe(false)` must hold before and after. Run `npx vitest run threadPagination threadSession` on the old interface first.
- [ ] In `threads/open/{useThreadPagination,threadSessionTypes,useThreadSession}.ts`, make `useThreadPagination(session, route, runtime): ThreadPagination` expose backward load, Find and synchronous pending only. Remove forward action and commit variant, not forward evidence. Keep request identity and cleanup.
- [ ] Create the prepend port and pager after the ledger in `timeline/ThreadTimeline.tsx`. Delete late binding and the cancellation trampoline. Preserve early `backController`, opening lifecycle, wait-for-rest and durable completion.
- [ ] Rerun the previous tests plus `npx vitest run threadBackPaginationController roomTimelineBoundaries featureOwnership`; commit on green.

### Task 3: Remove the disconnected seed wait

- [ ] In `threads/open/threadOpenSeedController.test.ts`, `threadSeedPrewarmController.test.ts` and `threadSession.render.test.tsx` test a longer seed at deferred start, unchanged seed, cold hold and stale same-ID job completion. Pin single publication with `expect(apply).toHaveBeenCalledTimes(1)` on the actual seed route. Run `npx vitest run threadOpenSeed threadSeedPrewarm threadSession.render` before deletion.
- [ ] In `threads/open/{threadOpenSeedController,threadSeedPrewarmController,threadSessionTypes,threadBootstrap,useThreadSession}.ts` and `timeline/{RoomSurface,ThreadTimeline}.tsx`, remove the no-op port, timer, active-thread options and unused return. Retain one identity-safe in-flight index, the synchronous seed reread and cold captured-seed branch.
- [ ] Repeat the tests, run `npx vitest run src/app/threads/open src/app/timeline`, and commit. Verify staged history, first paint, scrolling away, manual prepend and own-send in Playwright, including WebKit cases. Do not change timing tolerances.
