# Inline Canvas placement in agent replies

A trusted primary agent reply can place each bound inline Canvas at the first top-level paragraph containing only its event permalink.
The reply and the accepted original notice must share an immutable reply ID, sender, room and exact thread scope, and the binding must have a unique primary.
The permalink only selects an existing event; it never provides code, requests a remote lookup or grants permission.

`chatUiProtocol.ts` owns notice authority, and `prepareAgentReplyDom` projects placements from the same sanitized DOM used to render the rest of the reply.
A single index and projection per `ThreadTimeline` or `RoomRowsTimeline` nominates eligible events, while the renderer claims what it draws using the existing virtual row lifecycle.
Only a positively live latest owner parks unplaced notices, and a missing placement, removed link or inaccessible owner leaves a usable standalone notice.
A notice made available as a fallback stays available on later run activity until the renderer claims its placement.
Find in both timelines skips suppressed rows, while a direct jump can still reveal the original row.
Plain `m.notice` placeholders and progress edits count as reply bodies, but UI actions never do.

`RenderBody` preserves Canvas keys by original event ID and `FinishedWorkFold` keeps the placed answer separate from the preceding work.
The answer cannot move into collapsed work and remains mounted across ordinary reply replacements, completion and same-owner sidecar loading.
`InlineCanvasFrame` continues to own sandboxing, updates, panel handoff, saved state, sharing and confirmation, without styling the prose as a Canvas-only row.

Unbound, malformed, disabled, read-only and other-viewer cases retain ordinary link or notice behavior.
The main risks are duplicate hosts during row reconciliation, stale authority after a revision, and iframe reloads caused by moving rather than merely replacing DOM neighbors.
