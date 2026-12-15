# Opening a thread is a destination, not a series of scroll commands

When someone opens a thread at the newest reply, the first rows might be a short preview. The cache, server and row measurements can all change where the bottom is. None of them knows whether the reader still wants to be there. In particular, finishing a request is not permission to override a later choice.

## Ownership

Give the timeline's existing bottom-follow owner the opening decision for this visit. Establish it from committed navigation before the first placement, even when a warm open completes synchronously. Never infer it from a render observing pending work, a successful data load or proximity to the end. A visit is not just a thread ID: returning to the same thread after visiting another starts fresh. Opening a specific reply is not opening at latest. Preserve existing fork and local-echo behavior.

The thread session loads and publishes data. Backward pagination owns a request lock. Neither issues or suppresses opening pins. The virtualizer, focus controller and measurement effects keep their timing and geometry responsibilities. They consult the current decision before moving, including after a delay. An old visit or revoked request cannot act on a new one. Do not queue pixel offsets for later replay.

## Reader control

- Activating a header control or typing in the composer does not change the destination. Scrolling from the header still counts. Distinguish a hidden preview with no range from visible short history that can page backward.
- A bare press on message content interrupts automatic movement before selection handlers can commit. If it ends without a position choice, reconcile once when safe against current rows, even if nothing else renders. A contact ending outside the row must not strand the visit. Respect native scroll and momentum holds, including holds without an accumulated offset.
- Scrolling away, selecting text, navigating focus, revealing content in place, an accepted older page or navigating to a target supersedes opening. Guard both synchronous input and native movement reported later. Preserve the reader's visible content, not an obsolete pixel coordinate. A later explicit Jump to Latest is a new instruction.
- Keep ordinary edge-follow, matching live growth, durable edits, footer placement and own-send rules distinct from opening. Returning to the edge may qualify the next arrival, not revive a cancelled open.

## Boundaries and proof

Do not move the header, replace the virtualizer, introduce a second scroll controller or make unrelated room behavior follow all growth. Transfer the complete opening decision and delete superseded producers and consumers together. A second gesture filter in each controller would leave their decisions free to drift.

Gate history in a browser and compare a neutral header action, a press spanning hydration and genuine reader takeover. Check the last visible reply and the reader's surviving row, not just a request counter. Cover delayed and superseded work, native motion, selection and disclosure in timeline tests. Check Chromium and WebKit, wide and narrow. Device momentum remains a separate check from desktop WebKit.
