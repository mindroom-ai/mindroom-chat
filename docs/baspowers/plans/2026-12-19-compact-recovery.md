# Compact recovery implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**.
> Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development, with one writer for the shared send and adoption paths.

**Goal:** Recover a Compact caption and its surviving attachments exactly once in the confirmed thread.

**Architecture:** Settle the remaining submission in the existing send controller.
Use the blocked draft, paste store and adopting attachment board rather than a second queue.

**Tech Stack:** TypeScript, React, Slate, Jotai, IndexedDB, Vitest and Playwright.

**Spec:** [Recover a Compact submission in its confirmed thread](../specs/2026-12-19-compact-recovery-design.md)

## Global constraints

Keep ordinary files in memory only, preserve encrypted-room storage rules and add no dependencies.
Keep app and SDK files independent and thread text shared.
All source paths below are relative to `src/app/composer/`.

## Review focus

- The second file request has left the client when the account changes.
- The original account returns before delivery settles or is removed while paste recovery waits.
- A newer draft occupies the confirmed thread and the room reopens first.
- A second view submits while only the first has the failed file.
- A late acknowledgement must remove only delivered work from recovery.

## 1. Settle the confirmed destination

- [ ] In `__tests__/RoomInput.test.ts`, hold the second event, vary switch and response order and clear a newer thread draft twice.
- [ ] Run `just test RoomInput.test` and verify that switching first restores text in the room instead of the thread.
- [ ] In `useRoomInputSendSessionController.ts` and `RoomInput.tsx`, route started Compact recovery through one settlement decision after accounting for delivered items.
- [ ] Verify that late success never replays an event, sign-out restores nothing and unrelated destinations keep their behavior.
- [ ] Commit the settlement change with its regression.

## 2. Keep pasted text with its marker

- [ ] Reproduce room-first pruning and interrupted recovery in `keptPastes.test.ts` and the composer tests.
- [ ] Run `just test keptPastes RoomInput.test` and confirm the missing or misplaced bytes.
- [ ] Reuse `keptPastes.ts` and the existing draft lifetime in `roomInputDrafts.ts` to transfer only recoverable paste text before adoption in `useRoomInputAttachments.tsx`.
- [ ] Verify exact bytes after reload and no write after logout, then commit the paste change.

## 3. Keep adopted attachments and caption together

- [ ] Exercise competing app and SDK composers through actual submit handlers and confirm a caption-only send without the fix.
- [ ] Bind the adopted caption to the owning board in `useRoomInputAttachments.tsx` and check ownership before consuming shared text in `RoomInput.tsx`.
- [ ] Verify explicit retry, removal, independent new text and board disposal with `just test RoomInput.test useRoomInputAttachments`.
- [ ] Commit the change and run strict types, lint, units, build and the disposable Matrix browser journeys on the complete diff.
