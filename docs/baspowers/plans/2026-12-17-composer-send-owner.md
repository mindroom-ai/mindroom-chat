# Composer send ownership implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development for independent lifecycle review.

**Goal:** Remove competing indexes of sends without changing delivery or retention.

**Architecture:** Keep one client-scoped collection of active slots. A detached slot can offer its remaining work to a matching idle editor. The editor does not own completion.

**Tech Stack:** TypeScript, React, Jotai, Vitest and Playwright.

**Spec:** [Composer send owner](../specs/2026-12-17-composer-send-owner-design.md)

## Global constraints

Keep the attachment adapter, storage, voice, client shutdown and pending-submit contracts. No new routing or recovery policy.

## Review focus

Two simultaneous boards must stay independent. A busy replacement must finish first. A queued send must keep its destination. A late callback after unmount must still deliver. A rejected send must return to the correct board.

## Task 1: Give each live send one identity

- [ ] Characterize simultaneous boards with the same key in `src/app/composer/useRoomInputSendSessionController.test.ts`. Assert neither takes the other's cards. Reuse the busy replacement, queued room and post-unmount cases. Run the controller suite before editing production code.
- [ ] In `src/app/composer/useRoomInputSendSessionController.ts`, replace independent parking, progress and notification bookkeeping with one client collection of active slots. Derive presentation eligibility from the slot. Preserve `startSendSession` and `openedThreadParkKey` signatures. Delete obsolete subscriptions and cleanup paths.
- [ ] Run `just test src/app/composer` and the `e2e/composer/pending-upload-thread-pane.spec.ts` journeys, especially delivery rejection after leaving. Require one delivery after retry and no cross-thread exposure. Check net production deletion, then commit and review.
