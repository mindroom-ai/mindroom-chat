import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MatrixEventEvent,
  RoomEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import {
  createPreferLiveEventMapper,
  loadCachedRoomEvent,
  loadCachedThreadEvent,
} from './eventRepository';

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
  raw: Partial<IEvent>,
  room?: Room
): Promise<MatrixEvent> => {
  const map = mx.getEventMapper({ decrypt: false });
  const event = room ? createPreferLiveEventMapper(room, map)(raw) : map(raw);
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

const isNotFound = (error: unknown): boolean =>
  (error as { errcode?: string } | null)?.errcode === 'M_NOT_FOUND';

type UseRoomEventOptions = {
  /** Thread the event belongs to, so the thread cache is tried first. */
  threadId?: string;
  /** Confirm detached previews with the server instead of displaying a persisted copy. */
  current?: boolean;
};

/**
 * An event by id: the local copy when there is one, otherwise loaded once and kept.
 * `undefined` while loading, `null` when it could not be loaded.
 */
export const useRoomEvent = (
  room: Room,
  eventId: string,
  getLocally?: () => MatrixEvent | undefined,
  options?: UseRoomEventOptions
): MatrixEvent | null | undefined => {
  const threadId = options?.threadId;
  const current = options?.current === true;
  // A "known" SDK event can itself be a detached observation from persistent storage.
  const localEvent =
    getLocally?.() ?? (current ? room.findTimelineEventById(eventId) : room.findEventById(eventId));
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
    queryFn: async () => {
      if (!current) return fetchEvent(eventId, threadId);
      const raw = await mx.fetchRoomEvent(room.roomId, eventId);
      if (raw.event_id !== eventId || (raw.room_id && raw.room_id !== room.roomId)) {
        throw new Error('Unexpected event in room preview');
      }
      return hydrateLoadedEvent(mx, { room_id: room.roomId, ...raw }, room);
    },
    enabled: !localEvent,
    staleTime: current ? 0 : Infinity,
    gcTime: 60 * 60 * 1000,
    retry: (failureCount: number, error: unknown) => !isNotFound(error) && failureCount < 3,
  });

  useEffect(() => {
    if (!current || localEvent) return undefined;
    const refresh = (event: MatrixEvent) => {
      const relation = event.getRelation();
      const shown = queryClient.getQueryData<MatrixEvent>(queryKey);
      const redacts = event.isRedaction() ? event.getAssociatedId() : undefined;
      if (
        (redacts && (redacts === eventId || redacts === shown?.replacingEventId())) ||
        (relation?.rel_type === RelationType.Replace && relation.event_id === eventId)
      ) {
        // A detached result is not in the SDK's timeline and need not be updated by sync.
        // Discard the observation (also cancels an in-flight older response) before re-reading it.
        void queryClient.resetQueries({ queryKey, exact: true });
      }
    };
    room.on(RoomEvent.Timeline, refresh);
    return () => {
      room.removeListener(RoomEvent.Timeline, refresh);
    };
  }, [current, eventId, localEvent, queryClient, queryKey, room]);

  // Events and their newest edits decrypt after they are found or loaded, and edits arrive later;
  // repaint when they do. A local copy may still be decrypting, such as a thread reply that
  // arrived with the first sync.
  const shownEvent = localEvent ?? query.data;
  const shownEdit = shownEvent?.replacingEvent() ?? undefined;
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
  if (current && query.isFetching) return undefined;
  if (query.isError) return null;
  return query.data;
};
