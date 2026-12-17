# Open a thread from its own history and read positions

## Reader contract

An ordinary thread visit starts at the first identifiable unread message in the available history.
The New Messages divider stays there for that visit, even after the focused, visible opening acknowledges the messages already present.
A later arrival below the viewport stays unread until the reader reaches it.
An already read thread starts at Latest, including on a reload immediately after Jump to Latest.
Permalinks, pane transfers, local echo confirmation, forks and explicit reader actions keep their destinations.

## Why change the boundary

A thread can finish loading while a client restored from disk is still waiting for its first account-wide sync response.
On an idle connection the next event to release that response can be the very receipt that the opening would send.
Waiting for sync can therefore hide a usable thread until the reveal deadline and then show the wrong end.
A longer timeout or another attempt at the deadline would preserve that dependency.
Using cached rows alone instead would mistake a preview for a full thread, or show unread messages that this device has just acknowledged.

## Ownership

The thread session identifies when the current visit has a usable window, using its existing bootstrap, coverage and tail evidence.
The SDK publishing a root, a cached preview appearing, or a scrollbar reaching the bottom does not by itself establish that window.
A connected window can identify a first unread row when it reaches the root or contains the resolved read boundary.
An unresolved receipt is not evidence of an empty read history.
The opening can use the SDK's replayed receipts without waiting for unrelated live sync traffic.

Thread opening and receipt send deduplication bridge the gap between a successful local receipt request and its appearance in saved sync.
Unread counts, Activity and thread lists keep using their existing read state.
Keep a bounded, account-scoped lower bound for the exact room and receipt scope, using the acknowledged event identity and event time, not the request time.
A main receipt must never read a thread reply, and a thread receipt must never read another thread.
An accepted unthreaded Mark as Read covers the whole room under its own scope.
An attempted send, a synthetic echo or a remembered target alone cannot create this durable evidence.
Combine it with existing positions without moving backwards, including when a finishing edit ties its reply.
Clear it with the account and tolerate unavailable storage.
A read on another device that has not arrived yet can still change the next visit, not move the current one.

The timeline maps the decision to a visible row and freezes the opening target once.
The existing viewport owner places the divider or Latest and gives way to reader actions.
The existing 1,500 ms cutoff always reveals available content and ends unread selection without a speculative opening receipt.
Ordinary Latest placement still owns a caught-up opening when an answer grows after reveal or when the first page arrives after the cutoff.
A recovered unread finish on a revealed read placeholder instead keeps the start of the answer in view until the reader reaches the end.
No second timer, full-history fetch, extra sync request or post-reveal unread jump is needed.

## Proof

Hold live sync across a cold open while delivering real thread history, then check the first visible frame and the actual receipt request.
Repeat after an acknowledged Jump with a stale saved sync, and with a failed receipt that must not survive reload.
Check a delayed first page, a delayed long answer, an encrypted row that cannot yet render, arrival while reading above, Back and pane handoff.
Exercise both desktop and narrow Chromium and WebKit.
