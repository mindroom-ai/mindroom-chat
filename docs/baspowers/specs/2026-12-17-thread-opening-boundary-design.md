# Open a bare thread at its first provable unread reply

A thread opened without an event target lands at its first unread reply only when the loaded history and confirmed read position establish that reply.
Otherwise the thread opens at Latest as it did before, including when the history or sync is not ready, a receipt target is missing, or no replies are unread.
The receipt's posting time does not establish where the reader stopped.
A found reply uses the same event-target jump as a permalink without changing the URL or highlighting the reply.
The New Messages divider sits above the opening reply and does not move as read receipts advance during the visit.

Read receipts still follow the normal live-end rules, so a landing above the bottom does not clear the thread badge merely by opening it.
When all replies fit, the normal receipt code can read them at the live end, including a later arrival that still fits.
The change does not keep a separate record of locally sent receipts that have not arrived in sync.
There is no extra history fetch, sync wait, scroll owner, or receipt send.
Bottom follow, streamed-reply finishing, pane moves, and explicit permalinks retain their existing behavior.
