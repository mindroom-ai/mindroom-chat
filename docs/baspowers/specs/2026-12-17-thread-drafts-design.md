# A thread keeps its unsent work

When someone selects a reply, attaches a file and writes a caption, Back can leave them with only the caption on return.
A composer that looks ready to send an incomplete message is worse than an empty one.
Cancelling a queued upload can also strand the next message, and an account change can leave a delayed send without a safe place to return its text.

## Decision

Keep the draft with its signed-in session, room and canonical thread, not the component displaying it.
Reading position and focus follow presentation leases, while unsent work survives Back, a committed swipe, stepping, room changes and kept-pane swaps.
A local root that becomes a server event takes its draft with it, even offscreen.
A cancelled local root releases it.
Plugin and fork drafts stay separate and a passive preview cannot consume the draft.

Keep one handle for app-owned work and one enrollment per composer.
An empty handle can be pruned after the current commit when no reader or kept pane remains.
A reply, staged file, ongoing preparation or claimed work prevents premature disposal.
Only the owning operation can release a claim, including when encryption replaces a file or a view takes over a send.
Recheck encryption before delivery and keep failed preparation recoverable without sending a caption alone.
Ordinary file bytes stay in memory until send, removal or session teardown, so memory use follows the work left staged.
Do not silently evict work, add file persistence or widen encrypted-room storage.

## A press owns a payload

Use the existing client send slots rather than a second queue keyed by destination.
Capture the originating session, destination, reply selection, file batch and text before clearing the editor.
A queued text never borrows files or a replacement reply, even if the same event is selected again.
A cancelled claim cannot stop later entries from advancing in order.
A stalled upload still permits independent text under the existing rules.
Refresh must not replace a live slot, and a new thread must not inherit the old starter.

Check the client, account and claim immediately before issuing an event after asynchronous preparation.
Switching or signing out prevents new sends, but an issued request retains ownership until it settles.
Only a still-saved originating session can recover unsent text on disposal.
Never write it into the replacement account, revive a removed session or replay an accepted event.
Preserve the recording and dictation journal only for undelivered work, including words not present in delivered audio.

## Recovery

The pending row and send share one consumable caption, distinct from the outgoing message.
After a Compact file opens a thread, recover remaining work to that confirmed thread rather than the room or an unrelated reply or fork.
Keep newer work visible and offer the failed caption once when clear, including after reload.
For an undelivered large paste, reuse its stored text or recover the original bytes from the captured file if another tab pruned the row.
Revalidate the saved owner after asynchronous reads and before writing, respecting sign-out and the existing storage policy.
Never reintroduce a delivered paste marker.

## Alternatives and verification

Adding a navigation guard to each exit misses new routes and conflates an editor with its draft.
A dequeue-only fix permits sends after teardown or silently discards queued text.
A new persistent outbox would change storage and replay semantics without fixing the existing competing owners.
Instead, exercise the existing owners together with real navigation, cancellation, account transitions, delayed acceptance and rejection, independent pruning and reload.
Inspect the recipient's events, reply target and downloaded bytes as well as the returning editor.
