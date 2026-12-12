# Complete attachment sends implementation plan

1. Extend the existing composer submission marker. Update controller assertions first to pin
   the wire order, slots, dynamic `more`, plain text, long text, and failure/removal behavior.
   Verify and commit this protocol milestone independently of the UI.
2. Add a pure event-store projection. Test order independence, distinct confirmed events,
   relation scopes, and intactness. Keep memory proportional to loaded events, not marker values.
3. Apply the projection at the room and thread row boundaries and in the loaded display counts.
   Reuse the normal content renderer and file controls. Check caption editing, anchors, targeted
   links, and existing paste and voice folds. Leave SDK counters, read receipts, storage and
   loading native. Use existing desktop notification deduplication where it fits.
4. Verify ordinary composer sends against Tuwunel in Playwright: a new upload-root thread, an
   existing thread, Classic, caption and media-only sends, actual replies and incomplete fallback.
   Run the changed unit tests, targeted lint/format checks and strict type checking.

Self-review: No backend, SDK, schema or dependency changes are needed. The marker defines the
whole expected set; only the loaded projection hides rows. The paste and voice owners keep their
existing behavior, and no new lifecycle or recovery state is needed.
