# Explicit thread link implementation

1. Replace the broader link tests with coverage for the pair wire format, matching, unlink, ignore, redaction, and bounded cold discovery. Cover the picker, pasted replies, normal navigation, phone list, and absence of links from message text and forks.
2. Restore the pinned upstream behavior outside explicit pairs. Keep a small marker projection per client, use bounded Matrix reads, and share the v1 pair and unlink fixtures with the backend.
3. Keep the Quiet Glass picker and conditional header count. Use the standard thread route and rendering; retain only the marker-specific changes needed for silence and unread safety.
4. Run focused unit, browser, lint and type checks on eligible Mac runners. Full gates, live interoperability checks and screenshots are separate.
