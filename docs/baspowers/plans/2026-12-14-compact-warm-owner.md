# Compact Warm Owner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development for an independent check of the Back path.

**Goal:** Keep one validated display snapshot during Back.

**Architecture:** The index supplies the frozen result. The list keeps listening and resumes fresh projection on commit.

**Tech Stack:** React, TypeScript, Matrix JS SDK, Vitest, Playwright.

**Spec:** [Compact warm owner](../specs/2026-12-14-compact-warm-owner-design.md)

## Global Constraints

No extra SDK scan during the gesture, no storage or view-mode changes. Paths relative to `src/app/threads/overview`.

## Review Focus

- A warm peek reuses the same displayed threads without a sort.
- New threads and receipts appear after commit.
- Retry while paused still starts a real request.
- A cold or focused peek cannot show another result.
- Reconnecting after SDK changes must not leave stale membership.

---

### Task 1: Eliminate the second warm list

- [ ] In `useThreadIndex.warmPeek.test.tsx` check `expect(peek.roomThreadListThreads).toBe(previous.roomThreadListThreads)` and no extra projection. Add an SDK thread while paused and assert current membership and unread order after commit. Retain cold, reconnect and Retry checks in `useRoomThreadList.cache.test.tsx`.
- [ ] Run `npx vitest run useThreadIndex.warmPeek useRoomThreadList CompactRoomView.backPeek` on the old implementation; confirm the observable behavior and show the tests catch a stale response.
- [ ] In `useThreadIndex.ts` and `useRoomThreadList.ts` signal when the outer result supplies the list. Delete the global inner snapshot and peek-retry state. Skip unsurfaced projection, not loading or listeners. Read live SDK threads on exit and preserve normal incremental reuse.
- [ ] Rerun the targeted tests plus `npx vitest run src/app/threads/overview`; commit when green. Verify interactive swipe and scroll memory in Playwright.
