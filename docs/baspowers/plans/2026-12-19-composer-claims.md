# Composer attachment ownership implementation plan

> **For agentic workers:** Use the skill in Execution for the ownership change and verify the full diff independently.

**Execution:** baspowers:subagent-driven-development because the queue and recovery path share one ownership contract.

**Goal:** Delete duplicate attachment claim decisions without changing behavior.

**Architecture:** Carry a single live batch across send boundaries and project its surviving items into recovery.
The board owns card mutations and the session owns ordering and acknowledgements.

**Tech Stack:** TypeScript, React, Jotai, Slate, Vitest and Playwright.

**Spec:** [One attachment batch per submission](../specs/2026-12-19-composer-claims-design.md)

## Global constraints

No new registry, outbox, ordering or storage format.
Preserve remote delivery, visible retry, hidden pending, paste retention, account revocation and SDK isolation.
Require net production deletion and fewer independent ownership decisions.

## Review focus

- An older completion must not release a later attempt on the same file.
- Removing a queued paste must not send its marker without the bytes.
- Cancellation during preparation must free the next send without collecting later files.
- An encryption replacement must keep the retry with the same submission through navigation.
- A sibling composer must not send an adopted caption alone or receive another view's Reply.

## Task: Replace enrollment reconciliation from capture through recovery

Paths below are relative to `src/app/composer/`.

- [ ] Run the existing `__tests__/RoomInput.test.ts`, `useRoomInputSendSessionController.test.ts`, `useRoomInputAttachments.test.ts` and `dictation/dictationSendHandoff.test.tsx` characterization cases on the base.
- [ ] Pin any uncovered transitions using the real board and send queue, not a mock copy of claim logic.
      For an old settlement after replacement and reacquisition, assert `expect(access.snapshot().staged).not.toContain(replacement)` until the new attempt settles.
      For withdrawal and cancellation, assert the exact delivered event sequence, no orphan marker, and a freely sendable later attachment.
- [ ] Replace file-list enrollment in `roomInputAttachmentAccess.ts` and `useRoomInputAttachments.tsx` with an attempt-scoped claim over `TUploadItem[]` whose live members reflect replacement and withdrawal and whose `settle(): void` releases only that attempt.
- [ ] Pass the same claim through `RoomInput.tsx`, `pendingUploadSend.ts`, `dictation/dictationSendHandoff.ts` and `useRoomInputSendSessionController.ts` instead of shadow file sets, queue reconstruction and cross-slot release scans.
      Retain independent recorder protection in `useRoomInputVoice.tsx` and wake detached sessions on upload progress.
- [ ] Use the batch in `recoverUploadDraft.ts` and `roomInputDrafts.ts` for the recovered offer and its holder, eliminating item-token copying and separate fragment-keyed Reply bookkeeping.
      Test binding before publication, loss of the final companion, earlier acknowledgements, stale storage and newer Reply precedence.
- [ ] Run `just test src/app/composer` and the architecture cycle test, `just typecheck`, `just strict` and `just lint` on the new implementation and commit the passing change.
- [ ] Compare all production paths to `0aa434cba6`, tracing an extra preparation replacement through cancellation, adoption and retry before and after.
      Reject if any caller still has to mirror that replacement to keep the claim alive.
- [ ] Run final browser journeys for cancellation, retry after navigation and encryption, saved voice reload, account switch during an issued request, sibling adoption and paste recovery, then verify teardown.
