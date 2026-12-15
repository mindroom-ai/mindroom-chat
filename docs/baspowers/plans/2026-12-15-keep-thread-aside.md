# Keep a thread on the side Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development. Keep this as one integration task with small commits because the same move must transfer the conversation, change route and restore the pane together.

**Goal:** Move the thread being read to a stable side pane, and let all three overviews open it directly.

**Architecture:** Keep route-local panel rendering and share the existing capability, selection and move logic. Use the true room and root end to end; transfer a conversation's draft and reading place, not a copy of its timeline.

**Tech Stack:** React, TypeScript, Jotai, React Router, matrix-js-sdk, Vitest and Playwright.

**Spec:** [Keep the current thread on the side](../specs/2026-12-15-keep-thread-aside-design.md)

## Global Constraints

- One main route and at most one visible kept thread. No phone side UI or passive host. Preserve the Full/Beside preference and per-room memory.
- Reuse the existing account storage cleanup, panel, navigation, banner, drag, composer and virtualizer owners. No new packages or reverse layer imports.
- Use Quiet Glass, logical edges, named actions, English and all 16 translation overlays. Keep composer styling and unrelated card keyboard changes out.
- Use invented fixtures. Verify each behavioral slice red then green on an isolated checkout or runner snapshot. Use the repository's supported Node and Nix environment.

## Review Focus

1. A selected title, rename field or menu button is not a drag handle. Escape cancels a real drag.
2. The room may be unresolved on reload. A real leave, invalid drop or out-of-scope room must never activate the wrong composer.
3. A side send, file or Escape targets its own room even with a different main room. A moved draft keeps its reply and attachment, not another pane's.
4. A reader above the bottom must not jump to latest or clear new unread content during a move; an explicit link must still win.
5. A Back, resize or swap must not duplicate a view, lose the overview's place or turn a hidden panel into a reader.

---

### Task 1: Move a live conversation between the routed thread and the shared side pane

**Files and interfaces** (under `src/app/` unless noted):

- `navigation/secondThread.ts`, `room/useSecondThread.ts`, `preferences/accountStorageKeys.ts`: reuse `ThreadDragData`'s `{ roomId: string; rootId: string }` identity and `SecondThreadControl`'s `offers(roomId, rootId): boolean` and `open(roomId, rootId): void`. Distinguish an intentional main-header move from card opening. Resolve the scope using `navigation/threadNavigation.ts` and the existing overview exit target, including the session and resolved Space identity.
- `room/ThreadView.tsx`, `navigation/conversationView.ts`, `composer/useRoomInputAttachments.tsx`: an opt-in app-owned handoff for the active pair, retaining unique view registrations and the plugin default. `timeline/ThreadTimeline.tsx`, `timeline/roomTimelineScroll.ts` and `threads/open/useThreadSession.ts` own restoring the visible event, offset or latest marker. Change only the owners the tests require.
- `room/Room.tsx`, `room/RoomView.tsx`, `room/SecondThreadPanel.tsx`, `room/useRoomEscapeReadReceipts.ts`: integrate with `useRoomPanels`, route and read against the right room. Remove the forced `besideWhileSecond` override. `threads/ThreadContextBanner.tsx`, `threads/ThreadBannerChrome.tsx`, `threads/ThreadActionsMenu.tsx` and `i18n/locales/additions/`: optional `onKeepOnSide?: () => void`, `onSwap?: () => void` and `onExpand?: () => void` at the appropriate action slots. Prefer existing actions and labels where they mean the same thing.
- `room/SecondThreadOverviewHost.tsx` (new), composed in `shell/clientPages.tsx` and `shell/SpaceSectionPage.tsx`: `SecondThreadOverviewHost({ scope, children }: { scope: AllThreadsScope; children: ReactNode })` provides the same capability and end target within a `PanelRow`. Use the card's existing root and containing `data-room-id`. Share width behavior with the room using the measured row, not the viewport. Update `docs/architecture.md` to describe ownership.

**Red, green and commit checkpoints**

- [ ] Extend `room/useSecondThread.test.ts` and `room/Room.secondThread.test.tsx`. Cover the selection lifecycle: `expect(restored.focus).toBe(false)`, same-room memory after a visit, different Space isolation, unresolved then joined, membership loss and rejection of an invalid root. Show that the current room-only selection fails the overview handoff: `just test src/app/room/useSecondThread.test.ts src/app/room/Room.secondThread.test.tsx`.
- [ ] Implement scoped selection and validated open/close with existing panel arbitration. Rerun that command to green and commit the ownership change with its tests.
- [ ] Exercise a mounted thread moving with a chosen reply, text and staged file, and another with a different unsent reply. Test the actual remount via `room/ThreadView.test.tsx` or the browser journey below. Assert `expect(fileNamesInSide).toEqual(['notes.txt'])` and no file in the other thread. Record the first visible event before moving a scrolled thread and assert it remains visible after reflow. Confirm the current unmount loses state or restores the wrong place.
- [ ] Implement the minimal draft and scroll handoff. Check cleanup, plugin isolation, explicit target precedence and latest-following with `just test src/app/room/ThreadView src/app/composer/useRoomInputAttachments src/app/timeline/roomTimelineScroll src/app/threads/open`. Commit after the affected checks and move assertions pass.
- [ ] Extend `room/RoomView.threadColumn.test.tsx`, `room/useRoomEscapeReadReceipts.test.ts` and relevant banner or drop tests. Fail on the forced third column and missing Keep action. Check the actual target pair on Escape, mouse versus touch, menu/edit descendants and duplicate suppression. Keep the explicit Beside case.
- [ ] Wire Keep through the existing exit handler; wire Swap with replacement and preserved origin, Expand by promotion and Close without navigation. Scope the panel to its own room, supplying its own context and visible-only lifecycle. Verify `just test src/app/room/RoomView.threadColumn src/app/room/Room.secondThread src/app/room/useRoomEscapeReadReceipts src/app/threads/ThreadContextBanner src/app/room/SecondThreadDropZone`. Commit the actions with translations and tests.
- [ ] Add a failing cross-room journey in `e2e/threads/open-thread-beside.spec.ts` or an adjacent `e2e/threads/keep-thread-aside.spec.ts` with two joined rooms. Exercise app-wide and Space lists, both drag paths including cancellation, menu, modifier and focused shortcut. Assert the list remains in place, the correct room receives a side reply, and `await expect(page.getByTestId('second-thread-panel')).toHaveCount(1)` after opening another main thread and after returning. Check Back, Swap, Expand, reload, narrow recovery and phone exclusion. Run the affected Playwright specs against the disposable homeserver and verify the missing overview behavior fails.
- [ ] Compose the shared overview host and named narrow affordance, leaving the existing list, phone staging and page navigation intact. Update the old wide-screen browser expectation. Rerun the browser specs to green, verify the non-visible pane has no active readers, format changed paths, and commit the host and journey.
- [ ] Run `just typecheck`, `just strict`, `just lint`, `just test`, `just script-tests`, `just license-check` and the applicable push checks. Compare real before/after light, dark and narrow views. Review the full diff against the spec and each failure mode above.
