# A shared local thread index

## Outcome

Share discoveries across Compact, Space Threads and All threads before Matrix responds. Include every page of a server thread listing, not just visible cards or sidebar entries. A room visit can also discover a standalone root. Do not change the sidebar, filters, layout, navigation or the meaning of downloaded history.

## Who owns each list

Space and All read the shared summaries for their eligible rooms. Space uses them only for missing entries. A live entry, even an incomplete one, owns its counts, text and signals. Neither omission from a Space listing nor detached viewport or search hydration in Space can update or delete a shared row. Compact publishes discoveries but never reads or projects these rows. Its existing event cache, SDK list and history loaders still own its records, filters, signals, paging and position. A downloaded page can give Compact newer text, counts or people than Space or All have offline. Exact agreement must wait for confirmed evidence.

Share reply details from a server listing, real sync or complete history. Honor observed removals. A partial page, backfilled writers, the displayed card and an SDK root's merged unsigned bundle do not establish new reply facts. Publish a confirmed standalone discovery from room history as a root only, including cached roots. It never proves that a stored thread has lost its replies. When a confirmed count already excludes the redacted latest reply, keep the boundary timestamp without its ID. A lower count does not identify a deleted event. Do not compare a finish timestamp with an original event timestamp to choose a survivor.

Compact, Space and listings outside the live All index contribute discoveries, not refreshes. Insert a missing key or promote a standalone on the first confirmed listing without losing its newer root revision. A later listing in Compact or Space alone does not replace that shared thread. A cached SDK tail in Space is not a new discovery, even if its projected count looks confirmed. Only All refreshes rows from its ordinary live records. This preserves existing All behavior, including checkpointing its own cached SDK observations before a new listing arrives. Synced edits and durable deletion remain independent of discovery. Prefer trusted relay evidence when multiple agents claim the same user, and recheck trust on read.

## Bound the work, not the history

Replace the global checkpoint's per-room arrays with one summary per session, room and root in the existing event database. Keep view position separate. Start saving a newly discovered thread batch immediately rather than relying on the next timer or page exit. Use a room-ordered activity lookup (with root ID to break ties) and an indexed reverse lookup from a referenced event to its rows. A sparse multi-entry index on reserved metadata rows can serve both. Keep title notices and raw history in their own stores: a summary proves neither title ownership nor timeline coverage.

A single changed thread must not require serializing, reading or writing its whole room. Track dirty roots, compare only those rows, and commit them under the existing lease and removal checks. A partial observation cannot erase an unseen root or overwrite newer evidence. Treat a conflicting stored version as an input, not a successful save of the losing version. Do not introduce a parallel cache or writer service.

Read saved eligible anchors by key. Fill the global cold window up to 5,000 distinct cards with newest activity from eligible room streams. Read bounded pages, with work proportional to the requested window and eligible rooms, not all eligible history or all unrelated rooms. The cap never deletes rows. Space can reach older pages in its rooms. Compact retains its existing history pagination. Keep live lists complete. Hydrate the needed events for visible cards, signals and search without reconstituting thousands of SDK threads. Each view owns its filters, placement, pending work and detached event copies.

Whole-room blobs minimize bulk storage but amplify updates. Flat rows alone make edits cheap but still scan every row on dependent removal and reopen. An index costs more to populate, but lets a redaction find just the summaries it affects. Avoid seeding all history at startup. Preserve existing version 2 offline facts and location on database upgrade without walking the event store or keeping two active writers.

## One revision decision

Feed actual event copies and versioned observations into the existing thread revision resolver before selecting display text. Compare edits of the same event with the existing sender, relation, timestamp and ID rules. A readable edit with no preview supersedes older text; a not-yet-readable observation does not imply a clear. A removed edit cannot supply text. Keep reply identity, original activity, finish time and edit identity distinct. Within a view, presentation, plugin previews and search must use the same winning source. Never use a rendered card as another observation of itself.

Keep actual history loaders responsible for pagination, coverage, adoption of real SDK roots, relations, decryption and updates after writes. Keep receipts, membership, participation, agent trust and filters current. Persist only allowlisted evidence, not current trust or filter verdicts. Encrypted rooms store pointers only. Never install a detached display copy into the SDK.

## Lifecycle and checks

Batch durable redaction checks within the same transaction. Restrict reads to the room's marker prefix and bound returned keys by candidate work, falling back to point checks if dense. Honor in-memory removals too. In the event removal transaction delete a removed root and scrub only dependent evidence on other rows. Apply these rules to upgraded data and stale writers. Clear, eviction, leave, encryption transitions and session shutdown must not restore revoked content. Account for summary storage in the existing cache budget, including rooms without events. Keep live rendering available when storage fails.

Verify with real IndexedDB operations, reopened sessions before sync, upgrade fixtures and actual room history. Exercise one large room, many small rooms, eligible subsets, deep anchors and deletion-heavy rooms. Measure rows touched separately from timing. Compare each view with main on a bare cache restore before a count decrease, a finished answer behind a later title, a bundled root with a newer download, partial writer backfill and a surviving edit in a stale cache. Check that cold readers receive the listing, not the local page. The full formatted production delta against main must not exceed 150 additional lines net. Prefer removing duplicate owners over reducing clarity to meet a count.
