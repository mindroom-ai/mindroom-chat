# One owner for in-flight composer sends

A send can outlive the view that started it. Today the controller separately lists busy slots, indexes parked slots, and notifies views through a version table, a listener table and slot subscriptions. Completing, queuing or transferring work has to keep those representations in sync.

## Decision

The client’s collection of active sends is the authority. Each entry owns its delivery, callbacks, queue and optional offer to a replacement view. A mounted composer can present one entry. It must not take another while busy. A destination identifies where detached work may appear, not the send itself: two mounted views of one thread can send independently. Preserve the first offer for an occupied destination and the original room fallback when no view accepts a newly opened thread.

A transfer moves only remaining cards and rebinds the UI callbacks that follow the board. Keep captured send context, queued starts, retry, cancellation and completion independent of the lifetime of the original component. Use the existing attachment adapter. Do not copy file metadata into another registry.

## Limits

A single queue per destination would serialize unrelated views. A universal outbox would change partial failures, voice and dictation recovery. Neither is needed. Keep pending uploads, paste protection, account isolation, fork identity and transient draft disposal unchanged. Draft retention is a separate product change. Verify outgoing events as well as what the replacement editor shows.
