import { useEffect, useMemo } from 'react';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedRoomEvent,
} from '../event-store/cache/eventRepository';
import { useOptionalSyncEngine } from '../event-store/engine/engineContext';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { isZeroReplyStandaloneThreadRootEvent } from '../event-store/threads/compactThreadRootData';
import { createPreferLiveHydrator } from '../event-store/cache/preferLiveHydrator';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { findPlacedEvent } from '../matrix/room';
import { hydrateCachedEvents } from '../event-store/cache/eventCacheEditUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { createSessionId } from '../matrix/session/sessions';

/** Pins can outlive the loaded room timeline, including roots with no replies. */
export const usePinnedThreadEvents = (room: Room, enabled: boolean): MatrixEvent[] => {
  const pinnedEventIds = usePinnedEventIds(room);
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  const session = useActiveSession();
  const cacheSessionId = engine?.sessionId ?? session?.sessionId;
  const [version, refresh] = useForceUpdate();
  useEffect(() => {
    if (!enabled || !pinnedEventIds.length) return undefined;
    const ids = new Set(pinnedEventIds);
    const caughtUp = new WeakSet<MatrixEvent>();
    const observed = new Set<MatrixEvent>();
    const { roomId } = room;
    const leaseSessionId =
      cacheSessionId ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
    let cancelled = false;
    let generation = 0;
    const observe = (event: MatrixEvent) => {
      if (observed.has(event)) return;
      observed.add(event);
      event.on(MatrixEventEvent.Decrypted, onDecrypted);
    };
    const catchUp = (root: MatrixEvent, incoming?: MatrixEvent) => {
      const id = root.getId();
      if (cancelled) return;
      const loaded = room
        .getUnfilteredTimelineSet()
        .getTimelines()
        .flatMap((t) => t.getEvents());
      if (incoming && !loaded.includes(incoming)) loaded.push(incoming);
      const edits = loaded.filter((event) => {
        const relation = event.getRelation();
        return relation?.rel_type === RelationType.Replace && relation.event_id === id;
      });
      const replacement = getAppliedEdit(root);
      if (replacement) edits.push(replacement);
      const targets = new Set([id, ...edits.map((event) => event.getId())]);
      edits.filter(isUnreadableYet).forEach(observe);
      hydrateCachedEvents({
        room,
        events: [
          root,
          ...edits.filter((event) => !isUnreadableYet(event)),
          ...loaded.filter((event) => event.isRedaction() && targets.has(event.getAssociatedId())),
        ],
      });
      refresh();
    };
    const onReplaced = (event: MatrixEvent) => {
      // The mapper installs the winning edit before updating the raw bundle.
      queueMicrotask(() => {
        if (!cancelled && room.findEventById(event.getId()!) === event) catchUp(event);
      });
    };
    const checkPins = (eventIds: Iterable<string>) => {
      for (const id of eventIds) {
        if (!ids.has(id)) continue;
        const root = room.findEventById(id);
        if (root && !caughtUp.has(root)) {
          caughtUp.add(root);
          observe(root);
          root.on(MatrixEventEvent.Replaced, onReplaced);
          catchUp(root);
        }
        refresh();
      }
    };
    const onKnown = (_room: Room, eventIds: readonly string[]) => checkPins(eventIds);
    const onTimeline = (event: MatrixEvent) => {
      const id = event.getId();
      if (id && ids.has(id)) checkPins([id]);
      const target = event.getAssociatedId();
      if (
        !target ||
        (!event.isRedaction() && event.getRelation()?.rel_type !== RelationType.Replace)
      )
        return;
      for (const pinId of ids) {
        const root = room.findEventById(pinId);
        if (root && (pinId === target || getAppliedEdit(root)?.getId() === target))
          catchUp(root, event);
      }
    };
    const onDecrypted = (event: MatrixEvent) => {
      onTimeline(event);
      if (!caughtUp.has(event) && !isUnreadableYet(event)) {
        event.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
        observed.delete(event);
      }
      refresh();
    };
    const load = () => {
      if (cancelled) return;
      const lease = captureCacheStoreWriteLease(leaseSessionId, roomId);
      const attempt = ++generation;
      for (const id of ids) {
        const current = () =>
          !cancelled &&
          attempt === generation &&
          !findPlacedEvent(room, id) &&
          isCacheStoreWriteLeaseCurrent(lease);
        if (!current()) continue;
        const hydrate = createPreferLiveHydrator(room, (event) => {
          if (current() && (event.isRedacted() || isZeroReplyStandaloneThreadRootEvent(event)))
            room.addKnownEvent(event);
        });
        const adopt = async (raw: Partial<IEvent>) => {
          if (
            !current() ||
            raw.event_id !== id ||
            (raw.room_id !== undefined && raw.room_id !== roomId)
          )
            return;
          await hydrate(raw);
          if (current()) refresh(); // A same-id merge need not emit KnownEventsChanged.
        };
        const run = async () => {
          if (cacheSessionId && !room.findEventById(id)) {
            const cached = await loadCachedRoomEvent(cacheSessionId, roomId, id).catch(
              () => undefined
            );
            if (cached) await adopt(cached);
          }
          if (current()) await adopt(await mx.fetchRoomEvent(roomId, id));
        };
        void run().catch(() => {
          // Offline pins keep their cached content until sync resumes.
        });
      }
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (
        state === SyncState.Prepared ||
        (state === SyncState.Syncing &&
          previous !== SyncState.Syncing &&
          previous !== SyncState.Prepared)
      ) {
        load();
      }
    };
    const onDelete = (id: string) => {
      if (id === roomId) cancelled = true;
    };
    room.on(RoomEvent.KnownEventsChanged, onKnown);
    room.on(RoomEvent.Timeline, onTimeline);
    room.on(RoomEvent.Redaction, onTimeline);
    const redactionChanges = [
      RoomEvent.RedactionCancelled,
      MatrixEventEvent.BeforeRedaction,
    ] as const;
    redactionChanges.forEach((name) => room.on(name, refresh));
    mx.on(ClientEvent.Sync, onSync);
    mx.on(ClientEvent.DeleteRoom, onDelete);
    checkPins(ids);
    load();
    return () => {
      cancelled = true;
      room.removeListener(RoomEvent.KnownEventsChanged, onKnown);
      room.removeListener(RoomEvent.Timeline, onTimeline);
      room.removeListener(RoomEvent.Redaction, onTimeline);
      redactionChanges.forEach((name) => room.removeListener(name, refresh));
      mx.removeListener(ClientEvent.Sync, onSync);
      mx.removeListener(ClientEvent.DeleteRoom, onDelete);
      observed.forEach((event) => {
        event.removeListener(MatrixEventEvent.Replaced, onReplaced);
        event.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      });
    };
  }, [enabled, pinnedEventIds, room, mx, cacheSessionId, refresh]);
  return useMemo(() => {
    void version;
    return enabled
      ? pinnedEventIds
          .map((id) => room.findEventById(id))
          .filter(
            (event): event is MatrixEvent => !!event && isZeroReplyStandaloneThreadRootEvent(event)
          )
      : [];
  }, [enabled, pinnedEventIds, room, version]);
};
