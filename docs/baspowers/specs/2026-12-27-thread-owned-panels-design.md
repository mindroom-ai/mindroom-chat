# Thread-owned side panels

## Problem

A pull request panel opened in one thread stays open when the reader moves to another thread of the same room, so an unrelated thread shows it.
Four panels show one specific thing, and each keeps it by a different rule today.

| Panel | State today | On a thread switch |
| --- | --- | --- |
| Plugin panel (pull request) | `useState` and storage, by room | keeps the previous thread's request |
| Workflow | one atom for the session | keeps the previous thread's run |
| Attachments | view-scoped state, by account and room | keeps the previous thread's files |
| Canvas | `useState`, matched on the routed thread | hides and returns, only the last one |

## Rule

- A panel that shows one specific thing (plugin panel, workflow run, attachments, canvas) belongs to the conversation it opened in: a thread, or the room's own timeline.
- It hides when the reader leaves that conversation and shows again on return, also from another room or section of the app.
- A panel about wherever the reader is (Sub-agents, Members) stays open and follows; a conversation's own panel shows ahead of it without closing it.
- Computer still closes on a thread switch, and the call and its transcript stay with the room, ahead of the conversation's own panels.
- Opening a linked thread from the pull request panel keeps that pull request open in the linked thread too.
- A panel opened from the second column belongs to the main conversation, beside which it shows.

## Design

### One record

A new atom holds, by conversation, what each of the four has open: `Record<conversation, { plugin?, workflow?, attachments?, canvas? }>`.
A conversation is the room ID with the canonical thread root, or with nothing for the room's timeline.
`useConversationPanel(conversation, kind)` returns the value and a setter bound to that conversation, so a late update reaches its own conversation and no other.
The four existing hooks keep their interfaces and swap only where they hold state.
The atom is account state and resets with the account.

### Identity

The routed ID may be a reply, and a new thread's root starts as a local echo.
When the canonical root changes within one visit (same room and same routed address, or an echo that got its real ID), the record moves to the new root unless that root already has one.

### Explicit openings

An opening that names another conversation waits until that conversation shows, then goes through the usual one-panel rule there.
So the source conversation keeps its own panel, and a leaving phone page cannot take the request.
A request whose conversation never shows is dropped by the next navigation elsewhere.

### Layout

Filled and folded are kept by conversation for the four panels, and by room for the others, as today.

### Persistence

Only a plugin panel with `remember: true` survives a reload, now by conversation.
The app keeps one capped, most-recent-first list for the account, because panels are now normally left open.
Entries written by room are not read: they do not say which thread they came from.
Attachments, workflow runs and canvases stay in memory; attachment descriptors can hold decryption keys.

### Eviction

Redacting an attachment's event, or its revision, removes its tabs in every conversation, shown or hidden.
Leaving a room, or being removed from it, clears every record of that room.

### Unsaved answers

A free-text answer typed in the workflow panel survives a thread switch today, so its draft must survive the panel hiding.

## Matching plugin change

The pull request plugin passes `sidePanel` in the navigation for linked threads and for the chips on thread cards, instead of navigating and then calling `open`.
Chat then bumps its pinned plugin commit.

## Out of scope

- Restoring workflow, attachment or canvas panels after a reload.
- Any change to Computer, calls, or the second column.

## Proof

- A failing test first: a plugin panel opened in thread A must not show in thread B, and must return in A.
- The same journey for each of the four panels, with a room switch in between.
- Redaction and leaving the room while the attachment's thread is hidden.
- A reply address and a new thread's first message resolving to their root with a panel open.
- A live check in the real app with a second thread, a linked thread, a reload and a phone-sized window.
