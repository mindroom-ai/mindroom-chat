# Thread-owned side panels

## Problem

A pull request panel opened in one thread stays open when the reader moves to another thread of the same room, so an unrelated thread shows it.
Four panels show one specific thing, and each keeps it by a different rule today.

| Panel                       | State today                              | On a thread switch                   |
| --------------------------- | ---------------------------------------- | ------------------------------------ |
| Plugin panel (pull request) | `useState` and storage, by room          | keeps the previous thread's request  |
| Workflow                    | one atom for the session                 | keeps the previous thread's run      |
| Attachments                 | view-scoped state, by account and room   | keeps the previous thread's files    |
| Canvas                      | `useState`, matched on the routed thread | hides and returns, only the last one |

## Rule

- A panel that shows one specific thing (plugin panel, workflow run, attachments, canvas) belongs to the conversation it opened in: a thread, or the room's own timeline.
- It hides when the reader leaves that conversation and shows again on return, also from another room or section of the app.
- A conversation has at most one of the four open, because opening one already closes the others.
- Sub-agents and Members stay open and follow the reader.
- Opening one of the four still closes Sub-agents and Members, as today; one that returns with its conversation shows ahead of them and leaves them open behind it.
- Computer still closes on a thread switch, and the call and its transcript stay with the room, ahead of the conversation's own panel.
- Opening a linked thread from the pull request panel keeps that pull request open in the linked thread too.

## Design

### One record

`src/app/navigation/conversationPanels.ts` holds one atom, `Record<conversation, ConversationPanel | null>`.
A conversation is the room ID with the thread root, or with nothing for the room's timeline.
`ConversationPanel` is a union on `kind`: `plugin`, `workflow`, `attachments` or `canvas`.
`null` means closed here in this session, so a remembered panel does not come back by itself.
`useConversationPanel` returns the value and a setter bound to the account and conversation.
The atom is account state and resets with the account.

### Order

`computer`, `call`, `transcript`, then the four, then `subagents`, `members`, `thread`.
Canvas moves behind the call, and Sub-agents behind the four.

### Layout and the panel slot

The four keep their layout in the conversation record, so it travels with their content; the others keep their layout by room.
The slot key of the four includes the conversation, so one thread's mounted component never serves another.
A panel left behind by a conversation change goes at once, without its exit motion, so it never covers the next conversation.
Plugin callbacks (`open`, `close`, `showsRequest`, the frame) act only while their conversation shows.
Swapping the two thread columns clears the incoming thread's panel and its saved choice, so the other thread can show beside it.
Keep on side clears only the panel and saved choice of the conversation the exit returns to in the same room, whether it is the timeline or the source of a shared link.
An exit to an overview, another room or a page without a room leaves conversation panels alone, because the kept thread cannot show there.
Ordinary navigation still lets a returning panel show ahead of the second column without clearing the second thread.
On phones, SDK navigation without a side panel request that opens a panel closes the destination conversation's panel, so the panel does not cover the requested conversation.
Opening a room at an event leaves panels open, because the event may redirect into its thread.
Browser Back and Forward still restore panels in the conversations that own them.

### Openings that name another conversation

There is one handoff, `pendingRoomDestinationAtom`, and it now also carries Workflow and Sub-agents openings.
A request waits until its conversation shows, then goes through the usual one-panel rule there, so the conversation being left keeps its panel.
The room navigates for Workflow and Sub-agents requests; a `sidePanel` navigation has already done so.
Classic lists every thread's runs in the room's timeline, so those two open there without navigating.
A conversation change that leads elsewhere drops the request.

### Identity

The routed ID may be a reply, and a new thread's root starts as a local echo.
While the canonical ID is unknown, local changes use the routed address.
The first render at the canonical ID prefers the routed record, including `null`, if there is one.
The move gives the root the routed record and layout if present, and replaces the root’s saved entry if the routed name has one, unless only the root has an in-memory record (including `null`), in which case the routed entry is dropped.
An update at the root settles the move before changing the record, even if it comes from a child layout effect.
Without a routed saved entry, the move leaves the root’s saved choice alone so a presentation cannot erase it.

### Persistence

Only a plugin panel with `remember: true` survives a reload, now by conversation.
The app keeps one capped, most-recent-first list for the account, because panels are now normally left open.
A conversation reads its saved choice as it shows or resolves and, if neither name has an in-memory record, uses the routed entry if present and the root’s entry otherwise.
Rerenders in that conversation do not pick up writes from other tabs.
Entries written by room are not read: they do not say which thread they came from.
A local action synchronously saves the chosen panel if it is a remembering plugin and otherwise forgets the conversation's saved panel.
A presentation does not change the saved entry, and presenting a panel already shown does not change its ownership.
Attachments, workflow runs and canvases stay in memory; attachment descriptors can hold decryption keys.

### Eviction

Redacting an attachment's event, or its revision, removes its tabs in every conversation, shown or hidden.
Leaving a room, or being removed from it, clears every record of that room.
The popped-out attachment viewer closes when its conversation goes, so no dialog greets the reader on return.

### Plugin API

`openBesideThread` no longer replaces the request of a panel its thread already shows, because that panel is now the reader's own choice for the thread.
`opensOverMembers` now only lets `openBesideThread` take the place of the members list.

## Matching plugin change

The pull request plugin passes `sidePanel` in the navigation for linked threads and for the chips on thread cards, instead of navigating and then calling `open`.
Chat then bumps its pinned plugin commit in the same pull request.

## Out of scope

- Restoring workflow, attachment or canvas panels after a reload.
- Persisting filled or folded across a reload.
- Any change to Computer, calls, or the second column beyond Swap and Keep on side.

## Proof

- A failing test first: each of the four panels shows only in the conversation it opened in, and again on return, across a thread switch and a room switch.
- A job of another thread opens there and leaves the panel of the thread being left.
- A `sidePanel` navigation in the same room opens in the target thread only.
- Redaction and leaving the room while the attachment's thread is hidden.
- A reply address and a new thread's first message resolving to their root with a panel open.
- A live check in the real app with a second thread, a linked thread, a reload and a phone-sized window.
