# Opening an unread thread

A bare thread open lands at the top of the reply that makes the thread unread if its row is mounted and starts above the readable viewport at Latest.
The top respects the sticky header's scroll padding.
Earlier unread replies can sit above the landing point.

The decision is made once when the thread would normally reveal at Latest, with no additional wait or unread-history lookup.
A read thread, an unavailable reply or one already readable from its start, a jump to an event, a restored place, or a fork retains its ordinary placement.
Fitting replies keep following Latest as they stream.

After landing on an unread reply, the reader must reach Latest before the reply is marked read.
There is no new divider or read marker.
