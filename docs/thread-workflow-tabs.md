# Thread filters and workflow sections

Compact rooms, Threads, and All threads (including in a Space) share a toolbar.
The count opens statistics.
For me, Time, Filters, and search each have their own control.
Filters contains People, Tags, Visibility, and in Spaces, Rooms.
Its badge counts only its own active facets.
Active filter chips can be removed independently.
Clear returns to the view's defaults.

Compact, Thread Board, All threads, and the Live threads sidebar share one classifier, `event-store/threads/threadWorkflow.ts`.
They all label the fallback bucket **Open**, with no implication that it needs a response.
The first match wins:

1. Resolved: Done.
2. A thread background job awaiting approval: Open.
3. Streaming or a live thread background job other than a managed service: Working.
4. Currently snoozed (`isSnoozedAt`): Later.
5. Read and idle, with pending scheduled tasks or active triggers targeting this thread: Later.
6. Otherwise: Open, including read, idle threads.

Unread replies and pending foreground approvals or questions keep otherwise idle automation threads in Open, unless the thread is snoozed.
Later's **Next up** order uses the active snooze's end, otherwise the next scheduled run.
Threads with only triggers have no known return time, so they follow timed entries.
A trigger is not a schedule: it does not match the Scheduled filter.
The explicit Waiting filter in All threads still finds waiting threads across the selected rooms, independently of workflow grouping.
A foreground approval after resolve still appears in Waiting and Activity, but the thread stays in Done.

Live threads rows use a neutral conversation icon for ordinary Open discussions and a distinct icon for a structured approval or question waiting on the signed-in person, even in Working.
Compact cards show a waiting badge for those same requests, including an unresolved background-job approval.
The waiting cues use structured requests, not message text or who last replied.
The Needs you label in Activity, the Threads rail, and Quick Capture still means a structured request is waiting on you.

All four views use active thread-targeted triggers from the same client trigger cache.
All threads also shows them on standalone threads with no replies.
A trigger is attributed only to a room served by the responding MindRoom server.
The room header and thread banner share this cache.
Older servers fall back to per-room triggers for room views and contribute no cross-room triggers.
Live trigger wakes (including encrypted wakes after decryption) and finished runs debounce invalidation; streaming edits and run heartbeats do not.
Trigger expiry updates workflow and indicators without a new event.

Only published live jobs whose `thread_id` matches the root count; room-wide jobs do not.
Completion removes a job from the published list.
`finished` is only an internal jobs-bar display status, not an incoming job status.
Long-lived managed services (`service: true`) stay visible and stoppable in the jobs bar without keeping the thread in Working.
A service awaiting approval still counts as an approval wait.
Pending sends alone do not constitute Working.

## Live threads sidebar

Live threads shows only Open and Working.
Home spans eligible joined rooms; a Space limits its list to rooms in that Space and links to Open elsewhere.
It excludes DMs, emoji rooms, archived or replaced rooms, ignored threads, and threads started by ignored users.
**For me** is on by default: it keeps threads you take part in or that directly mention you, threads an agent posted for you, and eligible threads you pinned to the sidebar.
It is independent of workflow labels and waiting cues.

Both layouts select the same 50 rows at most: eligible pins first, then unpinned Working, then unpinned Open.
The flat list shows pins first and sorts the rest by latest activity.
**Group** shows Open before Working, with pins first in each section.
Unpinned Open rows sort by recent activity, and unpinned Working rows by thread start, newest first.
Group counts are taken before the cap.

## Layouts

List is the default.
Group and Columns need a MindRoom agent in the Compact room or in at least one room in the All threads view's scope, including when you open it in a Space.
Group organizes cards into Open, Working, Later, Quiet, and Done.
Columns presents them side by side on wide panes.
Group and Columns have their own ordering, so the list-wide sort and its lock are only available in List.
On phones, tap the thread count to lock or unlock the sort order.
Compact List hides Done and Snoozed by default.
Compact Group and Columns include both.
An explicit status inclusion from search or a migrated filter still narrows the list.

In Group and Columns, read, unpinned Open threads move to Quiet after 5 days of inactivity unless they have a pending approval or question, a mention, or a pending or failed send.
An expired snooze counts as activity.
Live threads omits Quiet in both layouts.
List does not split out Quiet, and Thread Board lists these threads in Open when it shows them.

Working goes by when each thread started, Open and Quiet by recent activity, and Done by when it was resolved.
In Group, Later defaults to **Last reply** (newest first), and you can choose **Next up** in the expanded header to sort by return time (`threadReturnTs`), with unknown times last.
Columns always uses **Next up**, but falls back to Group and its Later preference on narrow panes.
Pins lead each section.
Layout, section order and folds apply across Compact rooms and All threads and are stored on this device per account (`compactRoomSections:<userId>`).
The Later sort is stored separately on this device per account (`compactLaterSort:<userId>`) and is shared by Group in Compact rooms, global All threads, and Space All threads.
Quiet and Done are initially folded.
All sections can be folded and opened, even if only one is visible.
A change to the filter scope starts from the live order.
Moving the mouse over the list holds background reorders until the mouse leaves or rests for 700 ms.
Your own changes, such as resolving or pinning a thread, can move that card as soon as the click ends or its menu closes, without releasing the rest of the list.
Choosing a sort in the Later header reorders only that section without releasing the rest of the list.
Pressing on a card holds its place through the click, and an open card menu holds the order until it closes.
Keyboard focus alone does not hold it.

## Saved filters and search

Room and Space filters keep their existing per-user, per-room keys and storage version.
A stored workflow tab is read as a status filter and is not written back.
All shows all statuses; the legacy Needs you tab excludes done and snoozed; Done includes only done; Working includes streaming while excluding done and snoozed; Later excludes done but permits snoozed.
These mappings are approximate: live workflow sections still use the classifier, which has more context.
Migration preserves people, tags, rooms, text, unsupported query text, sort, For me, and Time.

`is:` and `-is:` status tokens still work in agent rooms, including OR expressions.
Plain agentless rooms in Threads view stay chronological without a toolbar.
In Compact, agentless rooms retain the toolbar and plain-text search, without agent-only status dimensions.
Time uses each thread's latest activity (or its known root timestamp).
While Time is active, the list refreshes at the next cutoff even if no new events arrive.

## Updates and cost

Compact overlays live jobs, active runs and triggers onto memoized base records.
Live-only updates do not rebuild base records or reread timeline history, and unchanged overlays keep their identity.
Thread Board reads live jobs, active runs and schedules from the same cross-room index as All threads and the Live threads sidebar.
Background-job and membership state events refresh only cross-room entries whose job flags changed.
Repeated lazy membership state does not rebuild records.

Scheduled tasks use the same trusted sender rule as the room schedule controls.
The cross-room index reads schedules once per room per flush, not per root.
State changes refresh only roots whose scheduled status changed, including a task's former root if it moved.
One-time schedules stop contributing at their execution time even without a state event, including when a recurring task or more one-time tasks remain on the same thread.
Compact and standalone entries in All threads also refresh at schedule deadlines.

All four views share the room signal cache to check foreground requests on threads that would otherwise go to Later.
Background-job approval is included independently.
In grouped layouts, Quiet also reads the signal cache so waiting, mentioned, or unread threads stay in Open.
Activity, reason chips and inline approval are unchanged.
