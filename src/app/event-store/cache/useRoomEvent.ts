import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type EventTimeline,
  type IEvent,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { isEventId } from '../../lib/matrixIds';
import { getSyncedEdit, onSyncedEdit } from '../../matrix/client/syncedEdits';
import {
  getSerializedReplacementEvent,
  isEventOrderedAfter,
  isSameSenderEditEvent,
} from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getAppliedEdit, isUsableEdit } from '../../matrix/protocol/untrustedContent';
import { collectMessageEdits, getLatestEdit } from '../../matrix/room';
import { findHistoryReply } from '../timeline/classicHistoryReplies';
import { loadCachedRoomEvent, loadCachedThreadEvent } from './eventRepository';

export const decryptLoadedEvent = async (mx: MatrixClient, event: MatrixEvent): Promise<void> => {
  if (!event.shouldAttemptDecryption()) return;
  const crypto = mx.getCrypto();
  if (!crypto) return;
  try {
    // The Rust crypto object the client exposes is also its decryption backend.
    await event.attemptDecryption(crypto as unknown as CryptoBackend);
  } catch {
    // A failed decryption leaves the event marked as such; a later key retries it.
  }
};

/**
 * Turn a raw event loaded outside the timeline (network or cache) into a `MatrixEvent`: the
 * client's mapper applies a bundled edit, then the event and its edit are decrypted when needed.
 */
export const hydrateLoadedEvent = async (
  mx: MatrixClient,
  raw: Partial<IEvent>
): Promise<MatrixEvent> => {
  const event = mx.getEventMapper({ decrypt: false })(raw);
  await decryptLoadedEvent(mx, event);
  const replacement = event.replacingEvent();
  if (replacement) await decryptLoadedEvent(mx, replacement);
  return event;
};

/** Fresh server observation, without the SDK mapper reusing a timeline or cached copy. */
export async function fetchDetachedRoomEvent(
  mx: MatrixClient,
  roomId: string,
  eventId: string,
  abortSignal: AbortSignal
): Promise<MatrixEvent> {
  const raw = await mx.fetchRoomEvent(roomId, eventId, { abortSignal });
  if (raw.event_id !== eventId || (raw.room_id && raw.room_id !== roomId)) {
    throw new Error('Unexpected event in room preview');
  }
  return new MatrixEvent({ ...raw, room_id: roomId });
}

type FetchRoomEvent = (eventId: string, threadId?: string) => Promise<MatrixEvent>;

const readCache = async <T>(read: () => Promise<T | undefined>): Promise<T | undefined> => {
  try {
    return await read();
  } catch {
    return undefined;
  }
};

/** Loads an event for `roomId`: thread cache, then room cache, then homeserver. */
export const fetchRoomEventFor = async (
  mx: MatrixClient,
  sessionId: string | undefined,
  roomId: string,
  eventId: string,
  threadId?: string
): Promise<MatrixEvent> => {
  if (sessionId) {
    const cached =
      (threadId
        ? await readCache(() => loadCachedThreadEvent(sessionId, roomId, threadId, eventId))
        : undefined) ?? (await readCache(() => loadCachedRoomEvent(sessionId, roomId, eventId)));
    if (cached) return hydrateLoadedEvent(mx, { room_id: roomId, ...cached });
  }
  return hydrateLoadedEvent(mx, await mx.fetchRoomEvent(roomId, eventId));
};

export const useFetchRoomEvent = (room: Room): FetchRoomEvent => {
  const mx = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const { roomId } = room;

  return useCallback(
    (eventId: string, threadId?: string) =>
      fetchRoomEventFor(mx, sessionId, roomId, eventId, threadId),
    [mx, roomId, sessionId]
  );
};

const errorCode = (error: unknown) => (error as { errcode?: string } | null)?.errcode;
export const SENDER_IGNORED = 'M_SENDER_IGNORED';

export type RoomEventObservation = MatrixEvent | { event: MatrixEvent; unverifiedEditId: string };

export const observedRoomEvent = (observation: RoomEventObservation | null | undefined) =>
  observation instanceof MatrixEvent ? observation : observation?.event;

const isNewerReplacement = (target: MatrixEvent, edit: MatrixEvent, baseline: MatrixEvent) =>
  !!target.getSender() &&
  isSameSenderEditEvent(target, edit) &&
  edit.getRoomId() === target.getRoomId() &&
  edit.getWireType() === target.getWireType() &&
  edit.getStateKey() === undefined &&
  edit.isRelation(RelationType.Replace) &&
  edit.getAssociatedId() === target.getId() &&
  edit.getId() !== target.getId() &&
  edit.getId() !== baseline.getId() &&
  Number.isFinite(edit.getTs()) &&
  isEventOrderedAfter(edit, target) &&
  isEventOrderedAfter(edit, baseline);

const readCurrentEditHint = (
  room: Room,
  event: MatrixEvent,
  eventId: string,
  linkedTimelines?: readonly EventTimeline[]
) => {
  const bundled = getAppliedEdit(event);
  const bundledId = bundled?.getId();
  const baseline =
    bundled && bundledId && !bundled.isRedacted() && !isKnownRedactedEventId(room, bundledId)
      ? bundled
      : event;
  if (event.isRedacted()) return { baseline };
  // Cache restoration can leave the replacement only on the loaded original.
  const loaded =
    room.findEventById(eventId) ?? (linkedTimelines && findHistoryReply(linkedTimelines, eventId));
  const edits = collectMessageEdits(
    eventId,
    loaded && loaded.getSender() === event.getSender() ? loaded : event,
    room.getUnfilteredTimelineSet(),
    getSyncedEdit(eventId, room.client)
  );
  const hint = getLatestEdit(
    event,
    edits.filter((edit) => {
      const id = edit.getId();
      return (
        isEventId(id) &&
        !edit.status &&
        !isKnownRedactedEventId(room, id) &&
        isNewerReplacement(event, edit, baseline)
      );
    })
  );
  return { baseline, hint };
};

// Backfilled targets can be missing from the server's replacement index. Verify just the newest
// local edit ID, using the original only for navigation if that newer revision cannot be verified.
const verifyUnbundledEdit = async (
  mx: MatrixClient,
  room: Room,
  event: MatrixEvent,
  eventId: string,
  abortSignal: AbortSignal,
  linkedTimelines?: readonly EventTimeline[]
): Promise<RoomEventObservation> => {
  const { baseline, hint } = readCurrentEditHint(room, event, eventId, linkedTimelines);
  const id = hint?.getId();
  if (!hint || !id) return event;

  abortSignal.throwIfAborted();
  try {
    const raw = await mx.fetchRoomEvent(room.roomId, id, { abortSignal });
    if (
      raw.event_id === id &&
      raw.room_id === room.roomId &&
      raw.sender === event.getSender() &&
      raw.type === event.getWireType()
    ) {
      const edit = new MatrixEvent(raw);
      if (edit.isRedacted() || hint.isRedacted() || isKnownRedactedEventId(room, id)) return event;
      if (isNewerReplacement(event, edit, baseline) && isUsableEdit(edit)) {
        event.makeReplaced(edit);
        return event;
      }
    }
  } catch (error) {
    abortSignal.throwIfAborted();
    if (errorCode(error) === SENDER_IGNORED) throw error;
  }
  return { event, unverifiedEditId: id };
};

type UseRoomEventOptions = {
  /** Thread the event belongs to, so the thread cache is tried first. */
  threadId?: string;
  /** Read a server-backed preview, never a potentially cache-restored SDK event. */
  current?: boolean;
  /** The room window's timeline snapshot changes when a history page adds rows. */
  linkedTimelines?: readonly EventTimeline[];
  ignoredUsers?: ReadonlySet<string>;
};
type RoomEventResult = MatrixEvent | null | undefined;
type CurrentRoomEventResult = RoomEventObservation | null | undefined | typeof SENDER_IGNORED;

/**
 * An event by id: the local copy when there is one, otherwise loaded once and kept.
 * `undefined` while loading, `null` when it could not be loaded. A current read also
 * distinguishes an ignored-sender refusal and may withhold text for an unverified newer edit.
 */
export function useRoomEvent(
  room: Room,
  eventId: string,
  getLocally?: () => MatrixEvent | undefined,
  options?: UseRoomEventOptions & { current?: false }
): RoomEventResult;
export function useRoomEvent(
  room: Room,
  eventId: string,
  getLocally?: () => MatrixEvent | undefined,
  options?: UseRoomEventOptions
): CurrentRoomEventResult;
export function useRoomEvent(
  room: Room,
  eventId: string,
  getLocally?: () => MatrixEvent | undefined,
  options?: UseRoomEventOptions
): CurrentRoomEventResult {
  const threadId = options?.threadId;
  const current = options?.current === true;
  const ignoredUsers = current ? options?.ignoredUsers : undefined;
  const previousIgnoredUsers = useRef(ignoredUsers);
  const linkedTimelines = options?.linkedTimelines;
  const localEvent = current ? undefined : (getLocally?.() ?? room.findEventById(eventId));
  const fetchEvent = useFetchRoomEvent(room);
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () =>
      current ? [room.roomId, eventId, threadId, 'current'] : [room.roomId, eventId, threadId],
    [room.roomId, eventId, threadId, current]
  );
  const query = useQuery({
    queryKey,
    queryFn: async (context) => {
      if (!current) return fetchEvent(eventId, threadId);
      const abortSignal = context.signal;
      const event = await fetchDetachedRoomEvent(mx, room.roomId, eventId, abortSignal);
      const edit = event.isRedacted() ? undefined : getSerializedReplacementEvent(event);
      if (isSameSenderEditEvent(event, edit) && edit.getRoomId() === room.roomId) {
        event.makeReplaced(edit);
      }
      return verifyUnbundledEdit(mx, room, event, eventId, abortSignal, linkedTimelines);
    },
    enabled: !localEvent,
    ...(current
      ? { staleTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false }
      : { staleTime: Infinity }),
    gcTime: 60 * 60 * 1000,
    retry: (failureCount, error) => {
      const code = errorCode(error);
      return failureCount < 3 && code !== 'M_NOT_FOUND' && code !== SENDER_IGNORED;
    },
  });

  const refresh = useCallback(() => {
    // Discard the observation, including any in-flight older response, before re-reading it.
    void queryClient.resetQueries({ queryKey, exact: true });
  }, [queryClient, queryKey]);

  useEffect(() => {
    const previous = previousIgnoredUsers.current;
    previousIgnoredUsers.current = ignoredUsers;
    if (!previous || !ignoredUsers || previous === ignoredUsers) return;
    if (![...previous].some((id) => !ignoredUsers.has(id))) return;
    // A refusal or an in-flight request may still reflect the previous ignore list.
    const state = queryClient.getQueryState(queryKey);
    if (errorCode(state?.error) === SENDER_IGNORED || state?.fetchStatus === 'fetching') refresh();
  }, [ignoredUsers, queryClient, queryKey, refresh]);

  useEffect(() => {
    if (!current || !linkedTimelines) return;
    const state = queryClient.getQueryState<RoomEventObservation>(queryKey);
    if (state?.fetchStatus !== 'idle') return;
    const data = state.data;
    const event = observedRoomEvent(data);
    // A history page can add revision hints without an onSyncedEdit call.
    if (!data || !event) return;
    const hintId = readCurrentEditHint(room, event, eventId, linkedTimelines).hint?.getId();
    if (hintId && (!('unverifiedEditId' in data) || hintId !== data.unverifiedEditId)) refresh();
  }, [current, eventId, linkedTimelines, queryClient, queryKey, refresh, room]);

  useEffect(() => {
    if (!current) return undefined;
    const onRedaction = (event: MatrixEvent) => {
      if (!event.isRedaction() || event.getRoomId() !== room.roomId) return;
      const redacts: unknown = event.getAssociatedId() ?? event.getWireContent().redacts;
      if (typeof redacts !== 'string') return;
      const state = queryClient.getQueryState<RoomEventObservation>(queryKey);
      const data = state?.data;
      const observed = observedRoomEvent(data);
      // The first response can still bundle an edit whose ID we do not know yet.
      if (
        redacts === eventId ||
        (observed && redacts === getAppliedEdit(observed)?.getId()) ||
        (data && 'unverifiedEditId' in data && redacts === data.unverifiedEditId) ||
        (!data && state?.fetchStatus === 'fetching')
      ) {
        refresh();
      }
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet === room.getUnfilteredTimelineSet()) refresh();
    };
    const stopEdits = onSyncedEdit((client, edit, targetId) => {
      // Edits to unopened replies need not have a Timeline event or update the detached original.
      if (client === mx && edit.getRoomId() === room.roomId && targetId === eventId) refresh();
    });
    room.on(RoomEvent.Timeline, onRedaction);
    room.on(RoomEvent.TimelineReset, onReset);
    // Sync also announces redactions the SDK did not insert on a timeline.
    mx.on(ClientEvent.Event, onRedaction);
    return () => {
      stopEdits();
      room.removeListener(RoomEvent.Timeline, onRedaction);
      room.removeListener(RoomEvent.TimelineReset, onReset);
      mx.removeListener(ClientEvent.Event, onRedaction);
    };
  }, [current, eventId, mx, queryClient, queryKey, refresh, room]);

  // Events and their newest edits decrypt after they are found or loaded, and edits arrive later;
  // repaint when they do. A local copy may still be decrypting, such as a thread reply that
  // arrived with the first sync.
  const shownEvent = localEvent ?? observedRoomEvent(query.data);
  const shownEdit =
    shownEvent && (current ? getAppliedEdit(shownEvent) : shownEvent.replacingEvent());
  const [, setRevision] = useState(0);
  useEffect(() => {
    if (!shownEvent) return undefined;
    // A held copy nothing has decrypted yet (one built from a cache or a bundle) is decrypted
    // here, as a loaded one is; the repaint follows its Decrypted event.
    void decryptLoadedEvent(mx, shownEvent);
    if (shownEdit) void decryptLoadedEvent(mx, shownEdit);
    const repaint = () => setRevision((revision) => revision + 1);
    let mounted = true;
    // BeforeRedaction fires before the SDK mutates the event.
    const repaintAfterRedaction = () =>
      queueMicrotask(() => {
        if (mounted) repaint();
      });
    const onRedactionCancelled = (redaction: MatrixEvent) => {
      if (redaction.getAssociatedId() === shownEvent.getId()) repaint();
    };
    shownEvent.on(MatrixEventEvent.Decrypted, repaint);
    shownEvent.on(MatrixEventEvent.Replaced, repaint);
    shownEvent.on(MatrixEventEvent.BeforeRedaction, repaintAfterRedaction);
    room.on(RoomEvent.RedactionCancelled, onRedactionCancelled);
    shownEdit?.on(MatrixEventEvent.Decrypted, repaint);
    return () => {
      mounted = false;
      shownEvent.removeListener(MatrixEventEvent.Decrypted, repaint);
      shownEvent.removeListener(MatrixEventEvent.Replaced, repaint);
      shownEvent.removeListener(MatrixEventEvent.BeforeRedaction, repaintAfterRedaction);
      room.removeListener(RoomEvent.RedactionCancelled, onRedactionCancelled);
      shownEdit?.removeListener(MatrixEventEvent.Decrypted, repaint);
    };
  }, [mx, room, shownEvent, shownEdit]);

  if (localEvent) return localEvent;
  if (current && errorCode(query.error) === SENDER_IGNORED) return SENDER_IGNORED;
  if (query.isError || (current && query.isPaused)) return null;
  // A current preview refetches on mount, so the optimistic fetching state hides cached data.
  // Live edits and redactions reset the query, so no old result survives their refetch either.
  if (current && query.isFetching) return undefined;
  return query.data;
}
