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
import { isRecord } from '../../lib/isRecord';
import { isUnreadableYet } from '../decryptionWaits';
import { getSameSenderBundledEdit } from '../editEvent';
import { collectRawRedactionTargets, isKnownRedactedEventId } from '../eventRevision';
import { isRoomMuted } from '../hooks/useRoomsNotificationPreferences';
import { getAppliedEdit } from '../protocol/untrustedContent';
import { exactThreadReceiptState, type ThreadReceiptState } from '../receiptReadTs';
import { watchRoomThreads } from '../watchRoomThreads';
import { onClientDeactivate } from './closeClient';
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
type CountHelpers = {
  ownJoinTsOf: (room: Room, userId: string) => number;
  ownLastTsIn: (
    room: Room,
    events: readonly MatrixEvent[],
    userId: string,
    threadId: string
  ) => number;
  countContext: (
    mx: MatrixClient,
    room: Room,
    events: readonly MatrixEvent[],
    threadId: string,
    readTs: number,
    userId: string,
    state: ThreadReceiptState | undefined,
    finishFor: (event: MatrixEvent) => MatrixEvent | undefined
  ) => { highlight: number };
};

const liveSync = (state: SyncState | null, data?: SyncStateData | null) =>
  state === SyncState.Syncing && !data?.fromCache && !data?.catchingUp;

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
  schedule: (roomId: string) => void,
  { countContext, ownJoinTsOf, ownLastTsIn }: CountHelpers
) => {
  const userId = mx.getUserId();
  if (!userId) return;
  const entries = new Map<Thread, Work>();
  let reading: Work | undefined;
  let live = liveSync(mx.getSyncState(), mx.getSyncStateData());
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
  const forget = (roomId?: string) => {
    for (const work of entries.values()) if (!roomId || work.room.roomId === roomId) drop(work);
  };
  const check = (work: Work, replies: Iterable<Reply>, fetched?: MatrixEvent[]) => {
    const { room, thread } = work;
    const state = exactThreadReceiptState(room, userId, thread.id, {
      thread,
      knownTargets: work.targets,
    });
    const ownTs = Math.max(
      work.ownTs,
      ownJoinTsOf(room, userId),
      ownLastTsIn(room, thread.events, userId, thread.id),
      ownLastTsIn(room, fetched?.toReversed() ?? [], userId, thread.id)
    );
    work.ownTs = ownTs;
    const receiptTs = state.readUpToTs ?? -Infinity;
    const readTs = Math.max(ownTs, receiptTs);
    let newest = -Infinity;
    let provisional = false;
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
      if (
        ts <= newest ||
        !countContext(
          mx,
          room,
          [event],
          thread.id,
          readTs,
          userId,
          ownTs <= receiptTs ? state : undefined,
          () => finish
        ).highlight
      )
        continue;
      if (work.pending.has(reply)) {
        provisional = true;
        continue;
      }
      newest = ts;
      // Keep the selected edit even if a redaction later erases its terminal metadata.
      work.hit = finish ? { event, bundle: finish } : reply;
    }
    const settled = newest > -Infinity;
    return { readTs, settled, matched: settled || provisional };
  };
  const readPages = async (work: Work) => {
    const roomId = work.room.roomId;
    const rootId = work.thread.id;
    let from: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const opts = {
        dir: Direction.Backward,
        limit: 100,
        abortSignal: work.lifetime.signal,
        localTimeoutMs: 8000,
        ...(from ? { from } : {}),
      };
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
        const event = new MatrixEvent({ ...raw, room_id: roomId });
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
      const { readTs, settled } = check(
        work,
        replies,
        replies.map(({ event }) => event)
      );
      if (settled || !next || replies.some(({ event }) => event.getTs() <= readTs)) return;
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
        // The SDK's local deadline is an AbortError too, but leaves the work signal active.
        const delay =
          isRecord(error) && error.name === 'AbortError'
            ? 1000 * 2 ** retries
            : threadListRetryDelay(error, retries);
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
    live = liveSync(state, data);
    if (!live) return;
    // A count-only sync can omit the thread without emitting a receipt or timeline event.
    for (const { room, thread } of entries.values())
      if (!hasServerUnread(room, thread.id)) schedule(room.roomId);
    wake();
  };
  const onReset = (room: Room | undefined, set: EventTimelineSet | undefined) => {
    if (room && set === room.getUnfilteredTimelineSet()) {
      forget(room.roomId);
      schedule(room.roomId);
    }
  };
  const onMembership = (room: Room, membership: string) => {
    if (membership !== 'join') forget(room.roomId);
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
  mx.on(ClientEvent.DeleteRoom, forget);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(RoomEvent.MyMembership, onMembership);
  const stopThreads = watchRoomThreads(mx, { onThread: (room) => schedule(room.roomId) });
  const stop = () => {
    live = false;
    stopThreads();
    clearTimeout(retry);
    forget();
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.Event, onEvent);
    mx.removeListener(ClientEvent.DeleteRoom, forget);
    mx.removeListener(RoomEvent.TimelineReset, onReset);
    mx.removeListener(RoomEvent.MyMembership, onMembership);
  };
  const offDeactivate = onClientDeactivate(mx, stop);
  return {
    stop: () => {
      offDeactivate();
      stop();
    },
    highlight: (room: Room, thread: Thread, unread: boolean, eligible: boolean) => {
      if (room.getMyMembership() !== 'join') return 0;
      let work = entries.get(thread);
      if (!unread) {
        if (work) drop(work);
        return 0;
      }
      const muted = isRoomMuted(mx.pushRules, room.roomId);
      const candidate = eligible && !muted;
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
