import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  readThreadHistory,
  type ThreadHistorySources,
} from '../event-store/threads/readThreadHistory';
import { summarizeThreadConversationCost } from '../event-store/threads/threadConversationCost';
import { isThreadHistoryEvent } from '../event-store/threads/threadFork';
import type { CostRead } from '../event-store/threads/useThreadConversationCost';
import { isRecord } from '../lib/isRecord';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  AI_RUN_METADATA_KEY,
  readOwnStreamStatus,
  TERMINAL_STREAM_STATUSES,
} from '../matrix/protocol/aiRun';

type CostArgs = Omit<ThreadHistorySources, 'signal' | 'onThread' | 'redactions'> & {
  threadId: string;
  viewerId?: string;
  ignoredUserIds: ReadonlySet<string>;
};

export const watchConversationCost = (
  { threadId, mx, room, viewerId, ignoredUserIds, ...sources }: CostArgs,
  signal: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (signal.aborted) return;
  const threads = new Map<string, Set<string>>();
  const redactions = new Map<string, MatrixEvent>();
  // Only IDs are queued during a drain. No sync object can extend the detached snapshot.
  const touched = new Set<string>();
  let arrival = false;
  let held: Map<string | undefined, MatrixEvent> | undefined;
  let unreadableEdits: MatrixEvent[] = [];
  let read: AbortController | undefined;
  const onThread = (roomId: string, id: string) => {
    const ids = threads.get(roomId);
    if (ids) ids.add(id);
    else threads.set(roomId, new Set([id]));
  };
  const refresh = () => {
    if (signal.aborted || read?.signal.aborted) return;
    read?.abort();
    queueMicrotask(() => {
      if (!signal.aborted) void load();
    });
  };
  const load = async () => {
    read = new AbortController();
    const current = read.signal;
    arrival = false;
    touched.clear();
    held = undefined;
    threads.clear();
    const redactionsAtStart = redactions.size;
    const history = await readThreadHistory(
      { ...sources, mx, room, signal: current, onThread, redactions: [...redactions.values()] },
      threadId
    ).catch(() => undefined);
    if (current.aborted) return;
    if (!history) return publish({ status: 'failed' });
    if (history.unavailable) return publish({ status: 'unavailable' });

    const { events, edits, complete, parentUnavailable, supersedableIds } = history;
    held = new Map([...events, ...edits].map((event) => [event.getId(), event]));
    // Unlike an arriving edit, a known redaction must not be published in an obsolete snapshot.
    if ([...redactions.keys()].slice(redactionsAtStart).some((id) => held?.has(id)))
      return refresh();
    const unreadable = [...held.values()].filter(isUnreadableYet);
    unreadableEdits = edits.filter(isUnreadableYet);
    unreadable.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
    current.addEventListener(
      'abort',
      () => {
        unreadable.forEach((event) => event.off(MatrixEventEvent.Decrypted, onDecrypted));
      },
      { once: true }
    );
    const editsByTarget = new Map<string | undefined, MatrixEvent[]>();
    for (const edit of edits) {
      const target = edit.getRelation()?.event_id;
      const siblings = editsByTarget.get(target);
      if (siblings) siblings.push(edit);
      else editsByTarget.set(target, [edit]);
    }
    publish({
      status: parentUnavailable ? 'unavailable' : complete ? undefined : 'failed',
      cost: summarizeThreadConversationCost(events, {
        historyComplete: complete,
        supersedableIds,
        ignoredUserIds,
        isTrustedSender: (userId) => isMindroomAgentUserIdForViewer(userId, viewerId),
        getEdits: (row) => editsByTarget.get(row.getId()) ?? [],
      }),
    });
    if (arrival || [...touched].some((id) => held?.has(id))) refresh();
  };
  const touch = (id: string) => {
    if (!held) touched.add(id);
    else if (held.has(id)) refresh();
  };
  const onEvent = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    const ids = roomId && threads.get(roomId);
    if (!ids) return;
    if (event.isRedaction()) {
      const id = event.getAssociatedId();
      if (!id || redactions.has(id) || (held && !held.has(id))) return;
      redactions.set(id, event);
      if (held) refresh();
      return;
    }
    const relation = event.getRelation();
    if (relation?.rel_type === RelationType.Replace && relation.event_id) {
      const content = event.getOriginalContent();
      const next = content['m.new_content'];
      if (
        event.isEncrypted() ||
        content[AI_RUN_METADATA_KEY] !== undefined ||
        (isRecord(next) && next[AI_RUN_METADATA_KEY] !== undefined) ||
        TERMINAL_STREAM_STATUSES.has(readOwnStreamStatus(content) ?? '') ||
        unreadableEdits.some((edit) => edit.getRelation()?.event_id === relation.event_id)
      )
        touch(relation.event_id);
    } else if ([...ids].some((id) => isThreadHistoryEvent(event, id))) {
      if (held) refresh();
      else arrival = true;
    }
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (isUnreadableYet(event)) return;
    const copy = held?.get(event.getId());
    if (copy && (event === copy || isUnreadableYet(copy))) refresh();
  };
  const onReset = (changedRoom: Room | undefined) => {
    if (changedRoom && threads.has(changedRoom.roomId)) refresh();
  };
  const onMembership = (changedRoom: Room) => {
    if (changedRoom.roomId !== room.roomId) onReset(changedRoom);
  };
  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.Redaction, onEvent);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(ClientEvent.Room, onMembership);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  signal.addEventListener(
    'abort',
    () => {
      read?.abort();
      mx.off(ClientEvent.Event, onEvent);
      mx.off(RoomEvent.Redaction, onEvent);
      mx.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Room, onMembership);
      mx.off(RoomEvent.MyMembership, onMembership);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
    },
    { once: true }
  );
  publish({ status: 'loading' });
  void load();
};
