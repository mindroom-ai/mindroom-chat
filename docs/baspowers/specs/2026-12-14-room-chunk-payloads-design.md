# Room history prepares data; the chunk owns the write

A room chunk can contribute events to several threads. Today the repository invokes two writers with substitute save callbacks to recover their arguments, defers a promise to a future commit, and prepares open seeds just to discard them. Make it explicit which path commits and which evidence it is allowed to persist.

## Boundaries

- Share private grouping and payload preparation with immediate room and thread writers. Keep serialization, counting, attachment attribution and early invalidation of redacted summaries in their existing phase. Preserve scope hints, including detached repairs. Immediate interactive projection still warms open seeds. A durable chunk neither reads nor writes them.
- A room page does not prove that the beginning of a thread was reached. Neither production caller passes that evidence. Delete the synthetic room-start calculation and test-only result array. Keep the root count fallback. A positive room-tail observation can set the tail; a missing or negative observation is unknown, never an instruction to clear a proven flag. Authoritative thread snapshots and reconciliation retain their own coverage rules.
- Prepare the existing room and thread save payloads, including pagination anchors from the downloaded page, and commit once with the original write lease and progress patch. Return the real write promise. Verify nonempty summary candidates in one batch after a successful write; publication failure remains soft. Failure or revocation must not publish an uncommitted title. Preserve direct-write return values, scoped verification and cache-store checks.

A new repository or transaction layer would duplicate the existing storage contract. Deleting only the impossible flags would leave the inverted save flow. Use the existing chunk transaction directly with no schema, key, wire, transaction-count or UI changes. Verify coverage, live and offline writes, rollback, redaction, encryption, relation repair, cursor provenance, title publication and cold reopen.
