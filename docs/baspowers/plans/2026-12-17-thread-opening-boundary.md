# Narrow thread opening implementation plan

[Design](../specs/2026-12-17-thread-opening-boundary-design.md)

- Resolve opening-only receipt evidence against named, loaded events without changing existing receipt readers or writers.
- Find the first unread reply only when the loaded thread history covers the read boundary.
- At the existing reveal boundary, queue a proved reply using the same target jump as a permalink and keep its divider fixed for the visit.
- Use normal Latest placement whenever there is no proved target, without fetching history or waiting for sync for this feature.
- Cover a proved boundary, an unloaded target, a posting-time-only receipt, and no unread replies in Vitest.
- Verify in the browser that the proved reply and its divider land together, unclear openings stay at Latest, and a short thread still reads a second arrival at the live end.
