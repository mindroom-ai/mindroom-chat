# Timeline row ownership implementation plan

1. Characterize fold behavior, then have the fold views supply closed-member anchors and break facts for dates, unread placement, and replies.
   Keep projections, pins, absorbed wakes, and open choices unchanged, and check receipt and jump targeting after a prepend.
2. Use lazy row visibility in `ThreadTimeline` and `roomTimelineRows` without building another list.
   Check mounted rows, Find, minimap, unread, and opening against their existing policies.
3. Make estimates follow what each row renders, including its author header and dividers.
   Replace the fixed 42px estimate where the rendered break is 34px or 44px, without changing the virtualizer or scroll controllers.
