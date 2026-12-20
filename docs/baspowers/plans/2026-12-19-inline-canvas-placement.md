# Inline Canvas placement implementation plan

The DevAgent implements the Chat slice in this worktree, with no nested agents, and hands the exact head to the parent for independent review and paired live verification.
The backend worker supplies a separate generated `inline-canvas-placement-v1.json` without changing the legacy Chat UI contract.

1. Write failing protocol and renderer tests for original authority, exact binding and first standalone paragraph recognition.
2. Implement immutable Canvas metadata in `chatUiProtocol.ts` and place keyed reply slots through `replyDom.ts` and `replyDomNodes.ts`.
3. Connect a shared Canvas projection to `ThreadTimeline`, `RoomRowsTimeline`, `TimelineViewport` and the existing row claim lifecycle without involving fold planners in draw state.
4. Keep placed children in one answer tree across streamed edits, folds and sidecar resolution using `renderAgentMessageContent.tsx`, `RenderBody.tsx`, `FinishedWorkFold.tsx` and the existing `InlineCanvasFrame` host.
5. Exercise two ordered controls in Playwright with real Matrix replacements, a genuine work fold, iframe identity, focused value and selection, no duplicate rows, and panel handoff.
6. Cover unbound or hostile references, other viewers, disabled Canvas, missing or removed references, terminal fallback, notice updates, row eviction and remount.
7. Copy the separate backend fixture unchanged, test its binding and update in `chatUiBackendContract.test.ts`, and check file parity when the backend supports placement.
8. Run focused Vitest, formatting, typecheck, strict, lint and related Playwright specs on an eligible AC runner, then report exact commands and outcomes.

Check in review that ordinary work folding and older notices stay unchanged, reachability survives jump and edit, no stale claim suppresses a standalone host, and existing confirmation and permission rules remain the only authority.

For the follow-up, exercise pause and resume with an active standalone iframe, then broaden the Find test to a bare Canvas title and verify that a direct event route still works.
Replace the previous-draw parking guard in `inlineCanvasPlacement.ts` and pass suppression into `RoomRowsTimeline.tsx` Find without changing fold planning.
