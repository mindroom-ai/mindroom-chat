# Reopen All threads from the last usable list

On a cold return to global All threads with no intervening activity, the first populated list should look and behave like the one the user left. It should not start at a handful of threads, reshuffle as rooms are discovered, or progressively fill in titles, names, tags and badges. Retain the filter, sort, group order, folds, counts and visible position. Tapping a restored card must use normal navigation immediately, including offline to the extent that local history and keys permit. This is not a delay to the app shell or a change to the splash screen.

## One list, two inputs

Save a replaceable, session-scoped checkpoint in the existing local event cache. Store compact facts needed by the existing multi-room model, plus the location of the visible window. Do not save React output, SDK objects, full histories, plugin payloads, credentials or media URLs with authentication. Prefer existing metadata, summaries and events to duplicate text. The shared index remains live-only. Reconstruct the list at the global merge seam, using the normal filter, grouping, card and navigation code. Restore the visible roots and bundled events first with the existing cache-first SDK facilities. Accurate position and readable visible cards matter before deep history; do not instantiate every SDK thread to paint.

Refresh in the background. Rediscovery is not a change. A short saved sync, a missing profile, a rootless thread, a partial page or a failed request is not evidence of deletion. Confirmed new messages, edits, lower counts, cleared tags, changed receipts, expiring states and removals must win. Standalone roots and indexed threads have different evidence for absence and share identity on promotion. Preserve the last coherent view during partial refreshes and write incrementally in ordinary use, not only on page exit. Prefer visible rooms and breadth across recent pages to deep pagination. Do not increase request concurrency or interfere with other consumers of a shared load.

## Safety and scope

Trust current session, room visibility, membership, ignores, redactions and encryption state, not the checkpoint. Never persist decrypted content or derived text from encrypted rooms. Use only safe pointers for them and restore from ciphertext locally; missing keys must not leak stale text. Cache invalidation, eviction, sign-out and delayed writes must respect existing fences. Corrupt, missing, disabled or blocked storage must fall back to today's live list. Preserve single-room, space, passive-pane, sidebar, Activity and normal navigation semantics. No new work for unrelated startup routes.

## Evidence

Warm and cold-reopen a synthetic mobile account with the same storage but a new client, hold Matrix traffic, compare the first usable frame to the last warm frame, open a thread before release, then check unchanged refresh and real mutations. Exercise a deep anchor and more than one page. Show before/after images using only invented content. State which browser/device and scale were actually tested.
