# Recover a Compact submission in its confirmed thread

A first file can open a thread while the second file is still on its way.
Leaving the account removes the pending row, but the response still decides which files arrived.
The old disposal path returned the caption to the room that started the send, whereas a failure with the account open used the confirmed thread.
This completes the late Compact recovery deferred in the [thread draft design](2026-12-17-thread-drafts-design.md).

## One settlement decision

The send owns the remaining submission until its last issued request settles, even if the user switches away and back.
Use the confirmed root recorded by delivery, not whether navigation succeeded or which editor is visible.
Keep the existing destination for sends that did not start a Compact thread, including replies, forks and staged destinations.
Account departure stops further requests but never decides whether an issued event succeeded.
Subtract acknowledged files and their paste markers before consuming the single recoverable caption snapshot.
Never replay accepted files or restore text already handed to a message row.

Offer the remaining caption under the confirmed thread's existing blocked draft key, separate from any later work.
The first eligible empty composer takes it once, without merging it into another draft or displacing a reply, recording or staged file.
The same rule applies if the last file arrived while the account was away and only the caption remains.
Only the retained originating session may recover its work, and clearing the account's drafts revokes outstanding writes.

## Attachment lifetime

Keep ordinary files on the existing live boards, in memory only, until removal, delivery or account teardown.
Do not recreate a discarded board after a switch or reload.
Move surviving large paste text to the confirmed draft in the existing paste store, using its captured original when the stored copy was pruned.
Check ownership after asynchronous reads and at the write boundary, without widening which content can be saved.
Restoring a marker must not race cleanup or make an incomplete send possible.

App and SDK views still share thread text and stage their own files.
When a view adopts a failed batch with files, associate that recovered text with the adopting board before publishing it.
Another view cannot send the shared caption without those attachments, including while the owner is offscreen.
Use actual attachment ownership, not caption string equality or a lock on the whole thread.
Consuming or clearing the draft, removing its attachments or disposing the board must not leave a stale restriction on later work.

## Alternatives and verification

Changing only the room key leaves pasted text behind and permits another view to send an incomplete message.
A persistent outbox would change privacy and replay behavior without resolving which composer may send the caption.
Instead, verify both failure orders, return before settlement, late acceptance, sign-out, competing views, paste cleanup and reload.
Check the returning editor, recovered bytes and recipient events after explicit retry, not just the draft keys.
