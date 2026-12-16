# Explicit thread links

A thread link is a symmetric connection between two different threads. Choose **Link a thread…** in the thread menu to pick a loaded thread or paste a permalink. A reply permalink selects its containing thread. A link count appears in the header only when links are available; open it to visit the other thread using normal navigation or unlink it. Use the existing thread title or a generic label, never a message excerpt.

Chat, the agent tool, and successful cross-thread sends use the same non-state `io.mindroom.thread.link` v1 markers. The two `link` markers share a random 64-character lowercase hex ID and a sender; each `m.reference` names only its own local thread root. A valid `unlink` at either endpoint removes that pair. Unpaired, ambiguous, ignored, and redacted halves do not make a link. Pasted message text and forks never create links.

Discovery is progressive and bounded. Observe live markers and check recent history when a thread opens; there is no all-history search. Decrypt candidate markers with the signed-in device and keep the projection in memory. Drop it on account teardown and remove a room’s markers on leave. Markers do not count as messages, mark messages read, or change room order.
