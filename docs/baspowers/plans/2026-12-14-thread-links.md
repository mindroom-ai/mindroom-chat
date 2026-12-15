# Linked conversation implementation

1. Pin the v1 parser and evidence lifecycle with Matrix-shaped tests. Reuse the URL extractor, permalink parser and fork references; subscribe at the session boundary and consume bounded cache and relation reads without a thread-by-thread crawl.
2. Use the main thread banner for the count and evidence panel, a Quiet Glass thread picker for adding links, and the existing More and message menus for explicit actions. Use normal Matrix delivery; validate targets at dispatch and show partial failure instead of claiming a link was created.
3. Jump via the existing room/thread/event navigation. Test link and unlink, fresh starts, sent evidence, edits and deletion, access and both jump directions. Copy and exercise the backend's committed v1 fixture verbatim; run focused Vitest and Playwright plus the static gates and build in an isolated personal Mac slot.
