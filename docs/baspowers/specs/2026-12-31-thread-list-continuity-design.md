# Thread lists that survive closing the screen

**Design and acceptance criteria.**
The reference for the implementation is MindRoom Chat `bdf9ccada1`.
The first application is All Threads, followed by a separately verified Space return through the same code.

## The rule

**Navigation changes demand for data, not the validity of data.**
A screen may ask for a scope, subscribe, pause and leave.
It cannot decide which rooms changed, reconstruct the account or discard the only record of pending changes.
A source that can change a result must supply a way to detect that change without the screen, a validity deadline, or an explicit reason not to reuse the result.
An optimization may narrow work only when its evidence covers the entire interval since the last accepted result.

For example, open a conversation from a list of 236 rooms and come back.
If nothing changed, check the rooms for changes without reopening any live timeline for standalone discovery.
If the user actually read the conversation, a receipt or a device-local seen mark may legitimately change that room.
If three other rooms changed, reconcile those rooms too, even if nobody was watching the list.
If the client lost sync, repair the affected coverage instead of declaring everything current.
The same rules apply whether React hid the screen, destroyed it or mounted two consumers.

## Why the current implementation breaks the rule

There is already a bounded live index, a durable summary per known root, and a retained checkpoint visit.
They do not by themselves describe every eligible top-level message with no replies, which a server thread listing can omit.
`useAllThreadsRooms.ts` discovers such messages from loaded room timelines and holds the results and outstanding refreshes inside the component.
On phone, hiding the list can disconnect effects and discard its pending batch, so reveal marks every room dirty.
On desktop, a new component first supplies an empty standalone map and later supplies the scanned map.
Both inputs look real to the downstream merge.

In a synthetic Chromium study at `12034e33c5`, one settled return scanned 2,808 events in 236 rooms and visited 7,808 entries twice, including 5,000 saved threads.
Desktop also rebuilt 5,616 projections transiently, not 5,616 DOM cards.
An experimental detector eliminated the scan and an extra pass together on unchanged repeated returns, but could not prove freshness.
Blind reuse missed a new standalone message on both layouts.
Another experiment avoided the transient projection builds by scanning earlier, but whole-journey renderer time got worse in three of four pairs.
Those controls motivate the boundary and the measurements below, not a speed estimate for this design.

## Ownership

| Owner | Keeps | Does not own |
| --- | --- | --- |
| Existing Matrix client, room and signal producers | Current SDK evidence, cheap change generations and revocations independent of any list | A hidden All Threads computation |
| Existing `threads/all/standaloneThreadEntries.ts` | One lazily accepted discovery result per current client and exact Room, including an empty result, plus evidence and expiry | Durable writes, filters, navigation or an event history |
| Existing bounded `crossRoomThreadIndex` | Its own live entries, fast change batches and reverse lookups for existing consumers | Complete standalone discovery or a durable catalogue |
| Existing event repository and checkpoint visits | Leased facts, restoration, conflict resolution, hydration and validated projections | Permission to skip a reread just because this process was quiet |
| `useAllThreadsRooms`, controller and views | Current demand, subscriptions, room catalogue, filters, presentation, held order, anchors, viewport and interaction | Raw discovery scans, cache validity, or ownership of dirty work across visits |

A change producer records facts about mutations, not a command to rebuild a screen.
The discovery owner compares those facts when asked and can serve the same room to All and Space.
The checkpoint still combines live, listed and durable evidence according to each view's authority.
The UI observes accepted results and chooses what to show.
This is a lifetime split inside existing features, not a new app-wide state framework.

For any future list feature, ask three questions in review: who can change this value, how does the reader know after every screen was closed, and what happens when it cannot know?
For example, a new badge that expires must expose its deadline from the badge's producer and add a disconnected-clock test before it can participate in reuse.
Adding another effect to the list is not a valid answer.
The same review rule applies to future screens, without forcing them to store or render the same data.

## The discovery contract

Keep the scanner as the reference computation for one room.
Expose a pure read of a reusable room result and a separate operation to reconcile one demanded room after subscription.
A miss is not an empty room, a partial catalogue, or a deletion.
A read must not install a listener, scan events, clear a dirty flag, schedule decryption or advance the accepted version.
The observer can drop a subscription without losing a pending invalidation.
A room moves from unknown to accepted only after a checked scan, and from accepted to stale on a source change or deadline.
Only a new accepted result can replace that stale state, while revocation instead drops the result immediately.
Mount, hide, Back and unmount are not transitions in this state machine.
A result is immutable once published and has one stable key per room and root.
Use existing entry equivalence to share equal rows by key, not by array offset, but preserve a distinct generation for changes in mutable evidence even when the visible text is equal.

Retain only the most recent accepted live discovery per room in a client-scoped, weakly room-keyed collection, never one per visit, filter, page or Space.
Allocate it on demand, not on sign-in.
Keep plain result fields and compact evidence, not extra SDK timelines, detached search copies, decrypted event graphs or reply histories.
Weak keys alone are not a cleanup policy because the SDK can retain a departed Room.
On leave, room replacement, deletion requiring a scrub, loss of authorization, cache revocation, deactivation or close, invalidate and release affected results through the existing producers even with no list subscriber.
Drop the client generation if the invalidation cannot be scoped safely.
A compatible engine, current lease where applicable, joined membership and exact current Room are required before reuse or publication.
A disabled cache must still permit live display.

### What counts as proof

| Input | Required treatment |
| --- | --- |
| Loaded events and thread models | Use continuous client signals plus explicit coverage for timeline replacement, additions, removals, local echoes, thread creation, updates, deletion, promotion, listing state, edits, decryption, redactions and cancellations, including changes outside the bounded index. |
| In-place changes | Check producer revisions such as `room.redactionVersion`, bundled edits and relevant SDK mutation paths, not just event IDs, timeline ends, pointer equality or counts. |
| Read state | Include the current user's receipts and hydrated proof, seen roots including pruning and other-tab storage events, and changes to the main receipt boundary. |
| Room and workflow state | Cover committed and pending tag values, second writes to the same key, rollback, pins, jobs, schedules, run replay, trust and known agents, member presentation and roles, room name, encryption and listing completion. |
| Time | Carry the earliest relevant active-run and schedule expiry and check it synchronously on demand, even if timers were suspended. |
| Scope and presentation | Reselect eligible rooms, parents, DMs, aliases and ignored users; keep time filters, snooze, triggers, membership search and display order with their existing readers and clocks. |
| Lost continuity | A missed producer interval, uncertain mutation, unsupported client, backwards clock, gap or reset forces recovery of the smallest provable scope. |

Reuse the source decisions behind `threadRecord.ts`, `threadSignalsReader.ts` and `allThreadsProjection.ts` rather than hand-copying the experimental detector.
The signal reader ignores most state events and the index's last change batch covers only its immediate predecessor.
Neither is a certificate for an arbitrary absence.
When no cheap authoritative source exists, use a targeted validation or decline reuse for that class of room.
Examples include a pending local echo whose ordering uses the current time, and a mutable SDK summary with no observed revision.
Do not add an all-roots validation loop to a supposedly constant-time room check.
Treat any unavoidable per-root probes as a separate measured cost and keep the existing checkpoint probes until a stronger source replaces them.

### One return, two independent kinds of freshness

1. **Subscribe and reconcile the live input.**
   A warm render may peek at a complete compatible result, including empty rooms.
   If a room is unknown, do not feed a partial map into the warm projection as if it were complete.
   Subscribe, compare again before paint, and reconcile missing, changed or expired rooms as one input batch.
   Compare captured versions again before acceptance, leaving a newer invalidation pending rather than acknowledging it with an older scan.
   If work cannot finish safely, expose an explicit pending state, not an incorrect count, a false empty result or a stale actionable card.
   Keep cold and already-authorized live-while-restoring behavior separate.
2. **Revalidate saved discoveries.**
   Start the normal bounded, anchor-first IndexedDB read on return, even on a live hit.
   A warm list represents the last accepted local facts plus current live evidence, not a claim that another tab has made no commits.
   Changes known only to storage can be incorporated only after the read, and later commits still require the normal notification or next read.
   Preserve removal fences, the winning stored revision, encryption constraints, pending local edits, current placement and user takeover.
   A bounded page's omission is not a deletion, and a known loss of coverage requires authoritative restoration, not merely adding missing rows.

On every asynchronous completion check the activation, account, engine, room, lease and relevant generation again before publishing or writing.
Do not let an abandoned render, Strict Mode replay, late decrypt or stale read consume newer work.
Decryption of eligible silent-audit candidates remains visible, post-commit work with the existing retry behavior.
A visible list may coalesce a burst, but invalidation must precede the existing 150 ms debounce and survive cleanup.
No new polling, list-owned decryption, discovery scans or projection rebuilds run while the list is covered.
Existing sync, independent index updates, authorized saves and privacy cleanup continue.

## Alternatives and scope

- **Keep the list mounted or refresh everything continuously:** rejected because phone already retains a component without continuous evidence, and eagerly expanding the bounded index shifts work to startup and background traffic while changing other consumers.
- **Put everything in a new session store or a retained visit:** a session store provides a clear API but would duplicate ownership and broaden the migration, while a checkpoint visit ties reusable live data to a particular scope, page and storage lifecycle.
- **Extend the existing discovery owner:** selected because both scopes already ask it the same room question and can share answers without sharing presentation or saved-page authority.

Only All refreshes shared summaries from ordinary live records.
Space still adds missing records, respects live stubs, retains just one compatible completed first page and independently verifies encrypted search and paging.
Compact keeps its own event cache, linked history and insert or promotion rules.
Keep promotion under the same key without losing newer edits, and preserve quiet rooms, offline evidence and the 5,000-root saved restore window without trimming live results or history.
Outside remains index-only, and Activity, sidebar, search, startup, SDK history retention and phone navigation are not migrations in this plan.

## What prevents a repeat

- **Ownership tests:** only the discovery owner can enumerate live timelines for this feature, production callers use the demand API, and the owner has no direct React, navigation, DOM or scroll dependency.
- **Source tests:** a typed table pairs each evidence category with mutations while disconnected, including expiry without an event, and compares reused results with a forced fresh reconstruction.
- **Lifecycle tests:** assert zero discovery scans and zero rediscovery-induced row rebuilds on a proven unchanged warm return, one named room after one stable local change, and no new discovery work during cover or startup.
- **Journey tests:** verify the first actionable frame, final full order and facts, anchor and focus on desktop and phone layouts, then measure through immediate reopen and post-return drain, including retained heap.

The first slice still permits a pass over eligible room evidence, the bounded storage read, SDK row validation, the remaining merge, filtering, sorting and visible rendering.
It does not promise constant-time Back or eliminate all account-sized work.
If an unchanged storage result still causes material work, suppress only a proven no-op publication in a separate change.
If the remaining merge dominates after that, extend the existing retained visit with accepted per-room projections and complete multi-batch evidence, with full validation on uncertainty.
Do neither speculatively.
The rollback is to force discovery misses at one boundary without changing stored data or restoring a second owner.
