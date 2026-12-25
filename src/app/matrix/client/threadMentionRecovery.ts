import {
  ClientEvent,
  ConnectionError,
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  SyncState,
  type EventTimelineSet,
  type MatrixClient,
  type Room,
  type SyncStateData,
} from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isUnreadableYet } from '../decryptionWaits';
import { getSameSenderBundledEdit } from '../editEvent';
import { collectRawRedactionTargets, isKnownRedactedEventId } from '../eventRevision';
import { isRoomMuted } from '../hooks/useRoomsNotificationPreferences';
import { getAppliedEdit } from '../protocol/untrustedContent';
import { isClientDeactivated, onClientDeactivate } from './closeClient';
import { releaseDetachedDecryptionsOnAbort } from './detachedEventDecryption';
import { getFinishingEdit, isStreamedReply } from './syncedEdits';
import { threadListRetryDelay } from './threadListRetryDelay';

type Reply = { event: MatrixEvent; bundle: MatrixEvent | undefined };
type Evidence = { targets: Map<string, MatrixEvent>; ownTs: number };
type Work = Evidence & {
  room: Room;
  thread: Thread;
  lifetime: AbortController;
  retries?: number; // Absent once the current attempt starts, until a retry is queued.
  redactions: Set<string>;
  hit?: Reply;
  pending: Set<Reply>;
};
type Assess = (
  room: Room,
  thread: Thread,
  evidence: Evidence,
  fetched?: MatrixEvent[]
) => {
  ownTs: number;
  readTs: number;
  highlights: (event: MatrixEvent, finish: MatrixEvent | undefined) => boolean;
};

const hasServerUnread = (room: Room, id: string) =>
  (room.serverThreadUnreadNotifications?.[id]?.notification_count ?? 0) > 0;
const redacted = (work: Work, event: MatrixEvent | undefined) => {
  const id = event?.getId();
  return (
    event?.isRedacted() ||
    (!!id && (work.redactions.has(id) || isKnownRedactedEventId(work.room, id)))
  );
};
const finishOf = (reply: Reply) => getFinishingEdit(reply.event, reply.bundle);

/** Retain enough to prove a receipt on a reply or its edit, not its text or ciphertext. */
const rememberTarget = (work: Work, event: MatrixEvent | undefined) => {
  const id = event?.getId();
  if (!event || !id || work.targets.has(id) || redacted(work, event)) return;
  work.targets.set(
    id,
    new MatrixEvent({
      event_id: id,
      room_id: work.room.roomId,
      origin_server_ts: event.getTs(),
      content: { 'm.relates_to': event.getWireContent()['m.relates_to'] },
    })
  );
};

/** A client-serial read of missing encrypted replies, with no SDK mapping or write-through. */
export const recoverThreadMentions = (
  mx: MatrixClient,
  assess: Assess,
  schedule: (roomId: string) => void
) => {
  const entries = new Map<Thread, Work>();
  let reading: Work | undefined;
  let live = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const discard = (work: Work) => {
    work.lifetime.abort();
    work.pending.clear();
    work.targets.clear();
    delete work.hit;
  };
  const drop = (work: Work) => {
    entries.delete(work.thread);
    discard(work);
  };
  const forget = (room?: Room) => {
    for (const work of entries.values()) if (!room || work.room === room) drop(work);
  };
  const check = (work: Work, replies: Iterable<Reply>, fetched?: MatrixEvent[]) => {
    const point = assess(work.room, work.thread, work, fetched);
    work.ownTs = point.ownTs;
    let newest = -Infinity;
    for (const reply of replies) {
      const { event, bundle } = reply;
      const streamed = isStreamedReply(event);
      const finish = streamed ? finishOf(reply) : undefined;
      if (redacted(work, event) || redacted(work, finish)) {
        work.pending.delete(reply);
        continue;
      }
      if (bundle && !streamed) {
        const replacement = redacted(work, bundle) || isUnreadableYet(bundle) ? undefined : bundle;
        if (getAppliedEdit(event) !== (replacement ?? null)) {
          event.makeReplaced(replacement);
          event.setPushDetails();
        }
      }
      if (
        event.isDecryptionFailure() ||
        (streamed ? !finish || isUnreadableYet(finish) : bundle?.isDecryptionFailure())
      )
        work.pending.add(reply);
      else work.pending.delete(reply);
      const ts = (finish ?? event).getTs();
      if (ts <= newest || !point.highlights(event, finish)) continue;
      newest = ts;
      // Keep the selected edit even if a redaction later erases its terminal metadata.
      work.hit = finish ? { event, bundle: finish } : reply;
    }
    return { readTs: point.readTs, matched: newest > -Infinity };
  };
  const readPages = async (work: Work) => {
    const roomId = work.room.roomId;
    const rootId = work.thread.id;
    let from: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const opts = { dir: Direction.Backward, limit: 100, ...(from ? { from } : {}) };
      // eslint-disable-next-line no-await-in-loop -- depends on the previous page and its token
      const { chunk, next_batch: next } = await mx.fetchRelations(
        roomId,
        rootId,
        'm.thread',
        null,
        opts
      );
      if (work.lifetime.signal.aborted) return;
      const replies = chunk.map((raw) => {
        const event = new MatrixEvent({ ...structuredClone(raw), room_id: roomId });
        const bundled = getSameSenderBundledEdit(event.event);
        const bundle = bundled && new MatrixEvent({ ...bundled, room_id: roomId });
        return { event, bundle };
      });
      const copies = replies.flatMap(({ event, bundle }) => (bundle ? [event, bundle] : [event]));
      const attempts = copies.map((copy) => mx.decryptEventIfNeeded(copy));
      releaseDetachedDecryptionsOnAbort(mx, copies, work.lifetime.signal);
      // eslint-disable-next-line no-await-in-loop -- decrypt this page before deciding whether to continue
      await Promise.allSettled(attempts);
      if (work.lifetime.signal.aborted) return;
      for (const reply of replies) {
        rememberTarget(work, reply.event);
        rememberTarget(work, reply.bundle);
        rememberTarget(work, finishOf(reply));
      }
      // The abort listener only needs to retain copies that can still be retried by crypto.
      const missing = copies.filter((copy) => copy.isDecryptionFailure());
      copies.splice(0, copies.length, ...missing);
      for (const copy of missing)
        copy.on(MatrixEventEvent.Decrypted, () => {
          const index = copies.indexOf(copy);
          if (index >= 0 && !copy.isDecryptionFailure()) copies.splice(index, 1);
          schedule(roomId);
        });
      const { readTs, matched } = check(
        work,
        replies,
        replies.map(({ event }) => event)
      );
      if (matched || !next || replies.some(({ event }) => event.getTs() <= readTs)) return;
      from = next;
    }
  };
  const pump = async () => {
    if (!live || retry || reading) return;
    const work = [...entries.values()]
      .filter((w) => w.retries !== undefined && !isRoomMuted(mx.pushRules, w.room.roomId))
      .sort(
        (a, b) => (b.thread.replyToEvent?.getTs() ?? 0) - (a.thread.replyToEvent?.getTs() ?? 0)
      )[0];
    if (work?.retries === undefined) return;
    const retries = work.retries;
    delete work.retries;
    reading = work;
    try {
      await readPages(work);
    } catch (error) {
      if (!work.lifetime.signal.aborted) {
        const delay = threadListRetryDelay(error, retries);
        if (delay !== undefined && delay >= 0) {
          if (retries < 3) {
            discard(work);
            work.lifetime = new AbortController();
            work.ownTs = -Infinity;
            work.retries = retries + 1;
          }
          if (error instanceof ConnectionError) live = false;
          else
            retry = setTimeout(() => {
              retry = undefined;
              void pump();
            }, delay);
        }
      }
    } finally {
      reading = undefined;
      if (!work.hit && !work.pending.size) work.targets.clear();
      schedule(work.room.roomId);
      wake();
    }
  };
  const wake = () =>
    queueMicrotask(() => {
      void pump();
    });
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    live = state === SyncState.Syncing && !data?.fromCache && !data?.catchingUp;
    if (!live) return;
    // A count-only sync can omit the thread without emitting a receipt or timeline event.
    for (const { room, thread, lifetime } of entries.values()) {
      if (!lifetime.signal.aborted && !hasServerUnread(room, thread.id)) schedule(room.roomId);
    }
    wake();
  };
  const onReset = (room: Room | undefined, set: EventTimelineSet | undefined) => {
    if (room && set === room.getUnfilteredTimelineSet()) {
      forget(room);
      schedule(room.roomId);
    }
  };
  const onMembership = (room: Room, membership: string) => {
    if (membership !== 'join') forget(room);
  };
  const onEvent = (event: MatrixEvent) => {
    if (event.getType() !== 'm.room.redaction') return;
    const targets = collectRawRedactionTargets([event.event]);
    for (const work of entries.values()) {
      if (work.room.roomId !== event.getRoomId()) continue;
      for (const id of targets)
        if (work.targets.has(id) || work === reading) work.redactions.add(id);
    }
  };
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(RoomEvent.MyMembership, onMembership);
  const stop = () => {
    live = false;
    clearTimeout(retry);
    forget();
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.Event, onEvent);
    mx.removeListener(RoomEvent.TimelineReset, onReset);
    mx.removeListener(RoomEvent.MyMembership, onMembership);
  };
  const offDeactivate = onClientDeactivate(mx, stop);
  return {
    stop: () => {
      offDeactivate();
      stop();
    },
    highlight: (room: Room, thread: Thread, eligible: boolean) => {
      if (room.getMyMembership() !== 'join' || isClientDeactivated(mx)) return 0;
      const muted = isRoomMuted(mx.pushRules, room.roomId);
      const candidate = eligible && !muted;
      let work = entries.get(thread);
      if (work && !hasServerUnread(room, thread.id)) {
        if (work.retries === undefined) discard(work);
        else drop(work);
        return 0;
      }
      if (
        work &&
        ((work.retries !== undefined && !candidate) ||
          (work.hit && (redacted(work, work.hit.event) || redacted(work, work.hit.bundle))))
      ) {
        drop(work);
        work = undefined;
      }
      if (!work) {
        if (!candidate) return 0;
        work = {
          room,
          thread,
          lifetime: new AbortController(),
          retries: 0,
          ownTs: -Infinity,
          targets: new Map(),
          redactions: new Set(),
          pending: new Set(),
        };
        entries.set(thread, work);
      }
      if (work.retries !== undefined) wake();
      if (muted || (!work.hit && !work.pending.size)) return 0;
      for (const reply of work.pending) rememberTarget(work, finishOf(reply));
      const { matched } = check(work, work.hit ? [work.hit, ...work.pending] : work.pending);
      // Presence only: the recovered reply can floor a highlight at 1, never change totals.
      return matched ? 1 : 0;
    },
  };
};
