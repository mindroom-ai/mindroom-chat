# Thread draft ownership implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**.
> Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development, with one writer at a time because the same send and recovery paths cross the tasks.

**Goal:** Keep unsent thread work intact across navigation and settle each submitted payload once.

**Architecture:** Extend the app draft handle, attachment enrollment and client send slots rather than adding another outbox.
Use a single recoverable snapshot and the existing draft and paste stores.

**Tech Stack:** TypeScript, React, Jotai, Slate, Matrix, IndexedDB, Vitest and Playwright.

**Spec:** [A thread keeps its unsent work](../specs/2026-12-17-thread-drafts-design.md)

## Global constraints

Keep ordinary file bytes in memory only and do not widen encrypted-room storage.
Do not alter plugin or fork draft identity, passive previews, keyboard bindings or the rules for independent sends beside a stalled upload.
Keep the existing dependency and layer boundaries.
Paths below are relative to `src/app/` unless prefixed with `e2e/` or `docs/`.

## Review focus

- A view releases its handle in the same commit that a kept pane takes it over.
- A slow send finishes after the same reply target has been selected again.
- Refresh occurs while a cancelled upload sits between two live sends.
- An account is removed after preparation starts but before event dispatch or recovery.
- An empty SDK view must leave a blocked caption alone while the destination holds retained app work or a parked or still-restoring recording.

## 1. Retain work, not views

- [ ] Reproduce Back on the baseline with a non-root reply, caption and small file in `e2e/threads/full-thread-draft-lifetime.spec.ts`.
- [ ] Pin same-commit takeover, local echo confirmation, preview isolation and disposal in `room/threadHandoff.test.tsx`, and same-target reselection and late encryption in `composer/__tests__/RoomInput.test.ts`.
- [ ] Use `room/threadHandoff.ts` for reader and kept-pane leases and `composer/roomInputDrafts.ts` for the `AppThreadDraft` handle with `mount(): () => void`, `prune(): void` and `dispose(): void`.
- [ ] Bind `room/ThreadView.tsx` to the app handle only for ordinary app threads and align `docs/architecture.md` with its lifetime.
- [ ] Keep `createEnrollment(store)` in `composer/useRoomInputAttachments.tsx`, distinguishing local ownership from all claims for preparation, retry and release.
- [ ] Run `just test threadHandoff useRoomInputAttachments RoomInput.test` and the Back, swipe and stepping journeys, requiring the exact reply, caption and file on return with nothing sent until explicit submit.
- [ ] Commit the retained draft and enrollment integration.

## 2. Settle every submitted payload

- [ ] In `composer/useRoomInputSendSessionController.test.ts` and `composer/__tests__/RoomInput.test.ts`, hold A, cancel B twice using distinct claims, enqueue text C, stage D and verify only A and C send in order.
- [ ] Repeat with a saved-account switch, with and without B, and deactivate during long-text preparation, expecting no new dispatch and recovery only for a saved owner.
- [ ] Run `just test useRoomInputSendSessionController RoomInput.test` to isolate failures before changing the queue.
- [ ] Share `takeSendDraftSnapshot(draft?: SendDraftSnapshot): Descendant[] | undefined` between `composer/pendingUploadSend.ts`, `composer/RoomInput.tsx` and `composer/useRoomInputSendSessionController.ts`.
- [ ] Make `releaseQueuedSends` advance past settled claims without borrowing later files, retaining the slot across refresh but not a thread change.
- [ ] Recheck `canSendSession(session)` after preparation and immediately before dispatch, returning unsent work to the captured owner on disposal and letting issued requests settle.
- [ ] Verify journal settlement and voice retry in `composer/dictation/dictationSendHandoff.test.tsx` and `composer/voice/savedVoiceDraft.test.ts` for both accepted and rejected sends.
- [ ] Rerun the controller cases plus `just test dictationSendHandoff savedVoiceDraft` and verify refresh and switch through the real editor before sign-off.
- [ ] Commit queue and account settlement together.

## 3. Deferred: recover a late failed Compact caption and its paste

Task 3 was deferred from the thread draft ownership changes and is tracked by the [Compact recovery plan](2026-12-19-compact-recovery.md).
The existing active-account retry still keeps the file and its offered caption on the canonical thread key and lets an eligible SDK or app composer adopt them together.
The steps below record the original handoff, including the case where a second tab prunes a paste while the original account is away and a Compact root has already been accepted.

- [ ] In `composer/__tests__/RoomInput.test.ts`, accept a root, remove the unsent paste row independently, reject the next event and assert the original bytes after reload behind a newer draft.
- [ ] In `composer/keptPastes.test.ts`, interrupt recovery with sign-out and require no recreated row.
- [ ] Run `just test keptPastes RoomInput.test` and confirm missing bytes before adding fallback.
- [ ] In `composer/keptPastes.ts` reuse stored text or the undelivered original file, validating the saved owner after reads and before writes.
- [ ] Route `restoreComposerFallback` and partial failure in the send controller to the confirmed Compact root only, consuming delivered markers and waiting behind newer work.
- [ ] Rerun both suites and check the recipient sees no duplicate root, attachment or caption after explicit retry.
- [ ] Commit recovery, then check the entire diff with strict types, lint, formatting, build, units and disposable Matrix browser journeys.
