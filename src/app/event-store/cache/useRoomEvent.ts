import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MatrixEventEvent,
  RoomEvent,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { getSerializedReplacementEventId } from '../../matrix/editEvent';
import { stripRedactedRelationsFromRawEvent } from '../../matrix/eventRevision';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import {
  loadCachedEventRedactions,
  loadCachedRoomEvent,
  loadCachedThreadEvent,
} from './eventRepository';
import { subscribeThreadCacheChanges } from './threadCacheChanges';

const decryptLoadedEvent = async (mx: MatrixClient, event: MatrixEvent): Promise<void> => {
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

const isNotFound = (error: unknown): boolean =>
  (error as { errcode?: string } | null)?.errcode === 'M_NOT_FOUND';

type UseRoomEventOptions = {
  /** Thread the event belongs to, so the thread cache is tried first. */
  threadId?: string;
  /** Drop redacted events and edits from detached draft quotes after the cache commits. */
  watchThreadRedactions?: boolean;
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
  const { roomId } = room;
  const threadId = options?.threadId;
  const localEvent = getLocally?.() ?? room.findEventById(eventId);
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const sessionId = useActiveSession()?.sessionId;
  const watchSessionId = options?.watchThreadRedactions ? sessionId : undefined;
  const queryKey = useMemo(
    () =>
      watchSessionId ? [roomId, eventId, threadId, watchSessionId] : [roomId, eventId, threadId],
    [eventId, roomId, threadId, watchSessionId]
  );

  const query = useQuery<MatrixEvent | null>({
    queryKey,
    queryFn: () => fetchRoomEventFor(mx, sessionId, roomId, eventId, threadId),
    enabled: !localEvent,
    staleTime: Infinity,
    gcTime: 60 * 60 * 1000,
    retry: (failureCount: number, error: unknown) => !isNotFound(error) && failureCount < 3,
  });

  const detached = !localEvent && query.data?.isRedacted() === false ? query.data : undefined;
  useRoomEventRevision(mx, room, localEvent ?? query.data);
  useEffect(() => {
    if (!watchSessionId || !threadId || !detached) return undefined;
    const checkRedaction = (changedId: string) => {
      if (changedId !== threadId) return;
      const ids = new Set([eventId]);
      const appliedId = getAppliedEdit(detached)?.getId();
      const bundledId = getSerializedReplacementEventId(detached);
      if (appliedId) ids.add(appliedId);
      if (bundledId) ids.add(bundledId);
      void readCache(() => loadCachedEventRedactions(watchSessionId, roomId, ids)).then(
        (redacted) => {
          if (!redacted?.size || queryClient.getQueryData(queryKey) !== detached) return;
          // A scrub can delete the row entirely. Only the committed marker proves redaction.
          if (redacted.has(eventId)) {
            queryClient.setQueryData(queryKey, null);
            return;
          }
          const raw = stripRedactedRelationsFromRawEvent(detached.event, redacted);
          const bundleChanged = raw !== detached.event;
          if (bundleChanged) detached.setUnsigned(raw.unsigned ?? {});
          const currentEditId = getAppliedEdit(detached)?.getId();
          if (currentEditId && redacted.has(currentEditId)) detached.makeReplaced();
          // A serialized replacement can be shown even when it isn't the SDK's applied edit.
          else if (bundleChanged) detached.emit(MatrixEventEvent.Replaced, detached);
        }
      );
    };
    checkRedaction(threadId);
    return subscribeThreadCacheChanges(watchSessionId, roomId, checkRedaction);
  }, [detached, eventId, queryClient, queryKey, roomId, threadId, watchSessionId]);

  if (localEvent) return localEvent;
  if (query.isError) return null;
  return query.data;
};

/** Repaint for SDK revisions of an already-held event, without loading it. */
export const useRoomEventRevision = (
  mx: MatrixClient,
  room: Room,
  shownEvent: MatrixEvent | null | undefined
): void => {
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
};
