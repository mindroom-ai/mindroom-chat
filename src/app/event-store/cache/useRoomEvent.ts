import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  type IEvent,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { onSyncedEdit } from '../../matrix/client/syncedEdits';
import { getSerializedReplacementEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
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

type UseRoomEventOptions = {
  /** Thread the event belongs to, so the thread cache is tried first. */
  threadId?: string;
  /** Read a server-backed preview, never a potentially cache-restored SDK event. */
  current?: boolean;
};
type RoomEventResult = MatrixEvent | null | undefined;
type CurrentRoomEventResult = RoomEventResult | typeof SENDER_IGNORED;

/**
 * An event by id: the local copy when there is one, otherwise loaded once and kept.
 * `undefined` while loading, `null` when it could not be loaded. A current read also
 * distinguishes a server refusal for an ignored sender from other unavailable events.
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
      const raw = await mx.fetchRoomEvent(room.roomId, eventId, { abortSignal: context.signal });
      if (raw.event_id !== eventId || (raw.room_id && raw.room_id !== room.roomId)) {
        throw new Error('Unexpected event in room preview');
      }
      // Even a timeline copy may come from IndexedDB. The SDK mapper reuses those copies,
      // including their cached edits, so hydrate the server observation separately.
      const event = new MatrixEvent({ ...raw, room_id: room.roomId });
      const edit = event.isRedacted() ? undefined : getSerializedReplacementEvent(event);
      if (isSameSenderEditEvent(event, edit) && edit.getRoomId() === room.roomId) {
        event.makeReplaced(edit);
      }
      return event;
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

  useEffect(() => {
    if (!current) return undefined;
    const refresh = () => {
      // Discard the observation, including any in-flight older response, before re-reading it.
      void queryClient.resetQueries({ queryKey, exact: true });
    };
    const onRedaction = (event: MatrixEvent) => {
      if (!event.isRedaction() || event.getRoomId() !== room.roomId) return;
      const redacts: unknown = event.getAssociatedId() ?? event.getWireContent().redacts;
      if (typeof redacts !== 'string') return;
      const state = queryClient.getQueryState<MatrixEvent>(queryKey);
      // The first response can still bundle an edit whose ID we do not know yet.
      if (
        redacts === eventId ||
        (state?.data && redacts === getAppliedEdit(state.data)?.getId()) ||
        (!state?.data && state?.fetchStatus === 'fetching')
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
  }, [current, eventId, mx, queryClient, queryKey, room]);

  // Events and their newest edits decrypt after they are found or loaded, and edits arrive later;
  // repaint when they do. A local copy may still be decrypting, such as a thread reply that
  // arrived with the first sync.
  const shownEvent = localEvent ?? query.data;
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
