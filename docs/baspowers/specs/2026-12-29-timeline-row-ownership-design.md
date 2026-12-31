# Timeline row ownership

Keep discovery and rendering specialized, and share the facts that tell each caller what a row represents.
Fold owners decide which break represents a closed member and whether the break participates in dates, unread placement, or reply adjacency.
An ordinary turn can hand unread off to a later message, but a scheduled break represents its actual unread member without replacing the jump target.
A scheduled break stands in for its final member in an adjacent reply, while an explicit reply to an earlier member can still quote it.
Membership and silent audit folds keep their existing room projection, and thread turn members keep their existing zero-height positions when closed.

Compute visibility for the rows a caller needs rather than building a second timeline.
Render each surface's own rows and let estimates use the same row facts, including the different heights of quiet break rows.
Do not add state, caches, eager history walks, or changes to scroll ownership.
