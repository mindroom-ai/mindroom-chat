# Thread-owned side panels: plan

Spec: `docs/baspowers/specs/2026-12-27-thread-owned-panels-design.md`.

**Goal:** the pull request (plugin), workflow, attachments and canvas panels show only in the conversation they opened in, and again on return.

**Size target:** about +120 net production lines, because one record replaces four kinds of state; stop and report before going past +200.

**Constraints**

- Reuse `pendingRoomDestinationAtom` as the only handoff; add no second queue, token or registry.
- Keep Computer, call, transcript, Members and second-column behavior as it is, apart from the order below.
- Never write attachment descriptors to storage.
- Test through `Room` where a reader would notice, and unit-test only the store.

## Task 1: the record

**Files:** create `src/app/navigation/conversationPanels.ts` and its test; modify `src/app/shell/useBindAtoms.ts`, `src/app/shell/accountState.ts`, `src/app/destinations/destinationCoverage.architecture.test.ts`.

```ts
export type ConversationPanel =
  | { kind: 'plugin'; id: string; request?: unknown; presented?: boolean }
  | { kind: 'workflow'; run: string; threadId?: string | null }
  | ({ kind: 'attachments' } & AttachmentTabsState)
  | { kind: 'canvas'; event: MatrixEvent };

/** `null`: closed here in this session, so a remembered panel stays closed too. */
export const conversationPanelsAtom = atom<Readonly<Record<string, ConversationPanel | null>>>({});
export const conversationKey = (roomId: string, threadId?: string | null) =>
  `${roomId}\n${threadId ?? ''}`;
```

- `useConversationPanel(conversation)` returns `[panel, update]`; `update` keeps its identity per conversation and takes a value or an updater.
- `moveConversationPanel(store, from, to)` moves a record unless `to` has one.
- `evictAttachments(store, eventId)` removes the tabs and the popped-out viewer that show the event or its revision, in every conversation, with the existing `removeTabs`.
- `useBindConversationPanels(client)` listens on the client for `RoomEvent.Redaction`, confirmed `ClientEvent.Event` redactions, `RoomEvent.MyMembership` (not joined drops the room's records) and `RoomEvent.LocalEchoUpdated` (moves the record from the old ID to the new one).
- `BeforeRedaction` is not re-emitted on the client, so `useAttachmentTabs` keeps that one listener on the room shown.
- Tests: a value written through one conversation's setter never shows in another; redaction reaches hidden conversations; leaving a room clears only that room; a local echo's record follows its real ID.

## Task 2: the four panels use it

**Files:** `src/app/room/Room.tsx`, `usePluginPanel.ts`, `useAttachmentTabs.ts`, `src/app/ui/panels/roomPanels.ts`, `useRoomDestinations.ts`, `src/app/messages/workflow-run/workflowRunShelves.ts`, `threadListStep.ts` and its callers.

- The failing test already exists: `Room.sidePanels.test.tsx`, "shows the %s panel only in the thread it opened in, and again on return".
- In `Room`, `const conversation = conversationKey(roomId, threadId)` names the owner; keep the routed key for the uses that need it (the Members override and the canvas load context).
- While the routed ID differs from the root, move a record from the routed key to the root's key.
- Canvas and workflow read the record and close with `update((now) => (now?.kind === kind ? null : now))`.
- `useAttachmentTabs` keeps its tab logic and takes its state from the record; the popped-out viewer closes when the conversation goes.
- `usePluginPanel` derives its panel: the record when there is one, else what the conversation remembers; delete `lookedUpIn`, `overMembers`, `othersOpen` and the Members argument.
- Remembered panels are one JSON list `[[conversation, { id, request }], …]`, newest first, at most 200, under the existing `:side-panel` storage; a presented panel is never written, and closing in presentation mode leaves the list alone.
- An explicit request about to open still keeps an older panel from mounting first.
- Order: `computer`, `call`, `transcript`, `canvas`, `workflow`, `attachments`, plugin panels, `subagents`, `members`, `thread`.
- `RoomPanel` gains `scope?: string`, which its layout is kept by instead of the room; opening a panel resets only its own scope's layout.
- The slot key of the four is `id` plus conversation, and `retainOnExit` refuses a key of another conversation.
- `open`, `close`, `showsRequest` and `frame.setLayout` act only while their conversation shows.
- `openBesideThread` leaves a panel that already shows alone.
- `useRoomDestinations` gets the shown workflow run as an argument instead of reading an atom.
- `workflowRunShelves` looks for any open workflow run of the room.
- `hasPluginPanel` in thread stepping existed because a step could lose the panel; it now returns with its thread, so remove the block if nothing else needs it.

Update the tests that fix today's behavior only where the spec changes it, and say in the commit which and why.

## Task 3: openings that name another conversation

**Files:** `src/app/navigation/destinationContext.ts`, `workflowPanel.ts`, `subagentsPanel.ts`, `src/client-sdk/room.ts`, `Room.tsx`, and the tests of the openers.

- The panel variant of `PendingRoomDestination` becomes `{ roomId; threadId?: string | null; id: string; request?: unknown; mode?: PanelMode }`: `undefined` is wherever the reader is, `null` the room's timeline.
- `navigateRoom` with `sidePanel` sends `null`.
- `openWorkflowRunPanel` and `openSubagentsPanel` send a request with `id: 'workflow'` or `'subagents'`; `workflowRunPanelAtom` goes, and `subagentsPanelAtom` is set when the room takes the request.
- One effect in `Room` takes requests, before `useRoomDestinations` runs: it opens one whose conversation shows (the root or the routed ID), navigates for the two built-in panels when another must show, and otherwise waits.
- That effect replaces the present `bind` effect and the present `takeRequest` effect.
- When the conversation changes and the waiting request names another, it is dropped.
- Check that going from one thread to another never commits the room's timeline in between, which would drop the request; if it does, handle that case and test it.
- Tests: opening a job of another thread leaves this thread's panel and shows the run there; the same for Sub-agents when that thread has its own panel; a same-room `sidePanel` navigation opens only in its target; Classic opens a thread's run in the timeline; an abandoned request does not open later in the same room.

## Task 4: docs

- `docs/client-plugins.md`: where a panel opens, layouts, `open`/`close` identity, `openBesideThread`, "Remembered panels" and the storage key.
- `docs/architecture.md` and `docs/ui-destinations.md` where they describe these panels, and the comments in `sidePanels.ts`.

## Task 5: the pull request plugin (own repository and pull request)

- `ThreadCardPullRequests.tsx`: a chip passes `sidePanel` in `navigateRoomThread` instead of calling `panel.open` after it.
- `LinkedThreads.tsx`: from the panel, off phones, pass the shown pull request as `sidePanel`, in this room and others; only the current thread's own row turns a filled panel to `beside`.
- After it merges, bump the commit in Chat's `bundled-plugins.txt` in the Chat pull request.

## Verification

- `npx vitest run src/app/room src/app/navigation src/app/ui/panels src/app/messages/workflow-run src/app/background-jobs src/app/shell src/app/destinations src/app/subagents`, then the full suite, type check and lint on a runner.
- `e2e/dockable-attachment-panel.spec.ts`, the workflow and plugin panel specs on a Mac.
- A live check with invented data: thread A with a pull request, thread B without, a linked thread, a job of another thread, a reload and a phone-sized window.
