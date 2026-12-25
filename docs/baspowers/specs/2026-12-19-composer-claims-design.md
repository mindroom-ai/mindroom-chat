# One attachment batch per submission

The goal of #1780 is cheaper changes to attachment ownership, not new behavior.
At `0aa434cba6` a visible card, an outstanding delivery and recoverable user input have different lifetimes.
Keep those distinctions, but stop reconstructing the same set of claimed items at each boundary.

## Trace and ownership

- The board stages a picked file or the bytes for a text marker, and owns presentation, removal and retry controls.
- Today a pending row hides files while the attachment hook also enrolls them, dictation tracks replacement file references and the queue snapshots which files may be withdrawn.
  The controller scans active slots again to decide which enrollments it may release.
- The send session owns wire order, marker positions, confirmed roots and acknowledgements, even after the pending row exits.
  An acknowledged item must not come back, and a missing paste must prevent incomplete delivery.
- Failure returns only the remainder for retry, behind newer work when necessary.
  A recovered caption is currently coordinated by an item token, a board binding and a separate callback keyed by the Slate fragment.
  The app and SDK can share text without sharing a board or Reply.
- Disposal stops new requests, but a retained account may recover after an issued request resolves.
  Logout revokes that right, and neither a picked file nor a Reply becomes newly durable.

## Decision

Make the existing attachment owner issue a batch for a send rather than accumulate files in a shared enrollment bag.
Pass that batch through preparation, queuing, handoff and settlement instead of rediscovering its members from the board and other slots.
A replacement updates the batch at the attachment mutation boundary, a withdrawal removes membership, and settlement releases only that attempt's remaining claim.
A board transfer must not withdraw a file or interrupt its upload.
The pending row describes visibility, not a second lifetime for delivery.
Keep voice protection before a send exists and keep hidden rows distinct from visible enrolled retry cards.

Carry the recoverable caption, batch, target and optional exact Reply together through rollback and adoption.
The current holder identifies a specific board with surviving companions, never a thread-wide lock or a string match.
Keep the existing blocked draft's storage representation as a projection, with fresh reads before adoption and after asynchronous paste work.
Merging offers, replacing text, clearing the last file, closing a view and hiding it under Activity must retain their different effects on ownership.
Do not replace a live newer Reply or transfer one from a different draft.

Deriving every claim by inspecting all live controllers would remove enrollment but couple the board to queue, dictation and pending internals.
A new coordinator around those internals would preserve the duplicate decisions.
Use the existing attachment boundary instead, and let delivery report outcomes rather than manage enrollment.

## Independent acceptance criteria

At the baseline, production callers in controller and dictation contain twelve enrollment or release calls, the controller reconstructs tracked attachments seven times, and five modules directly access the adopted item token.
These are search anchors, not a line-count target.
Delete the cross-slot release scan, dictation's shadow file set and per-caller adoption-token propagation, without recreating them under new names.
A new preparation replacement must update membership in one place without edits to queue, dictation, recovery and retry to synchronize identifiers.
Require a net reduction in production lines, counting all changed production paths and excluding tests and documentation.
Reject a facade, a second file registry, or a smaller diff that drops behavior.
Check correctness separately, including cancellation, retry after encryption changes, retained and revoked accounts, sibling composers, missing paste bytes and independent saved voice after reload.
