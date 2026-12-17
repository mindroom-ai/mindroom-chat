# Explicit thread links

A thread link is a symmetric connection between two different threads. Choose **Link a thread…** in the thread menu to pick a loaded thread or paste a permalink. A reply permalink selects its containing thread. A link count appears in the header only when links are available; open it to visit the other thread using normal navigation or unlink it. Use the existing thread title or a generic label, never a message excerpt.

The Chat picker, new Chat forks, the agent tool, and successful agent cross-thread sends use the same non-state `io.mindroom.thread.link` v1 markers. The two `link` markers share a random 64-character lowercase hex ID and a sender; each `m.reference` names only its own local thread root. A valid `unlink` at either endpoint removes that pair. Unpaired, ambiguous, ignored, and redacted halves do not make a link.

When the server acknowledges the first message of a Chat fork, Chat tries to link it to its immediate parent thread, not the cutoff reply. This is best-effort, in the same room or across rooms, and does not affect delivery or opening the fork. Pasting a URL into a message or opening an existing fork does not create a link.

Discovery is progressive and bounded. Observe live markers and check recent history when a thread or its overview picker opens; there is no all-history search. Decrypt candidate markers with the signed-in device and keep the projection in memory. Drop it on account teardown and remove a room’s markers on leave. Markers do not count as messages, mark messages read, or change room order.

Deploy mindroom-tuwunel `v2.1.0-mindroom.16` or newer before rolling out thread links. Homeservers without silent marker support may still notify, as with other silent features.
