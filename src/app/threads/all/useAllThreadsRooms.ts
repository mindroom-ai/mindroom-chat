import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import { nextSnoozeWakeTs } from '../../event-store/threads/threadSnooze';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { onReceiptProofHydrated } from '../../matrix/receiptReadTs';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import {
  hasActiveRoomMindroomAgent,
  subscribeAgentTrust,
} from '../../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isAgentTrustStateEvent } from '../../matrix/protocol/roomAgentTrust';
import { isAiRunStreaming } from '../../matrix/protocol/aiRun';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { SCHEDULED_TASK_EVENT_TYPES } from '../../matrix/protocol/scheduledTaskContract';
import { isSilentRunAuditCandidate } from '../../matrix/protocol/silentScheduleRun';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { StateEvent } from '../../matrix/types/room';
import {
  areCrossRoomThreadIndexEntriesEquivalent,
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import type { ReturnFrame } from '../overview/resolveReturnVisit';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  buildRoomCatalog,
  getThreadRoomKind,
  useConversationRooms,
  type AllThreadsScope,
} from './roomCatalog';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { scanStandaloneThreadEntries, type StandaloneRoomEntries } from './standaloneThreadEntries';

const DEBOUNCE_MS = 150;
const ROOT_STATE_TYPES: ReadonlySet<string> = new Set([
  MINDROOM_THREAD_TAGS_EVENT,
  ...SCHEDULED_TASK_EVENT_TYPES,
  MINDROOM_ACTIVE_RUNS_EVENT,
  MINDROOM_BACKGROUND_JOBS_EVENT,
]);

const shouldRescanTimeline = (
  event: MatrixEvent,
  room: Room,
  indexedEntries: ReadonlyMap<string, CrossRoomThreadIndexEntry>
): boolean => {
  const relation = event.getRelation?.();
  if (relation?.rel_type === RelationType.Replace) {
    if (isAiRunStreaming(event.getContent?.() ?? {})) return false;
    const targetId = relation.event_id;
    if (!targetId || indexedEntries.has(getCrossRoomThreadIndexKey(room.roomId, targetId))) {
      return false;
    }
    const target = room.findEventById?.(targetId);
    return Boolean(target && isZeroReplyStandaloneThreadRootEvent(target, undefined, room));
  }
  if (event.threadRootId && event.threadRootId !== event.getId?.()) return false;
  return !isNestedThreadReplyEvent(event);
};

const readStandalone = (
  previous: ReadonlyMap<string, StandaloneRoomEntries>,
  rooms: ReadonlyMap<string, Room>,
  ids: Iterable<string>,
  userId: string,
  onRoot: (room: Room, event: MatrixEvent) => void
) => {
  const next = new Map(previous);
  for (const id of next.keys()) if (!rooms.has(id)) next.delete(id);
  for (const id of ids) {
    const room = rooms.get(id);
    if (!room) continue;
    const entries = scanStandaloneThreadEntries(room, userId, (event) => onRoot(room, event));
    const before = next.get(id);
    if (before?.room === room) {
      entries.entries = entries.entries.map((entry, i) => {
        const held = before.entries[i];
        return held && areCrossRoomThreadIndexEntriesEquivalent(held, entry) ? held : entry;
      });
    }
    // Even an equivalent scan can be the only notification of mutable SDK evidence.
    next.set(id, entries);
  }
  return next;
};

// Only try loaded standalone roots. The SDK owns retries when keys arrive.
const decryptAuditRoot = (room: Room, event: MatrixEvent) => {
  if (
    isSilentRunAuditCandidate(event.event) &&
    event.shouldAttemptDecryption?.() &&
    room.client?.getCrypto?.()
  )
    void room.client.decryptEventIfNeeded?.(event).catch(() => undefined);
};

/** A single client subscription tracks only the rooms in this overview. */
export const useAllThreadsRooms = (
  scope: AllThreadsScope,
  passive = false,
  {
    indexOnly = false,
    resolveReturn,
  }: { indexOnly?: boolean; resolveReturn?: ReturnFrame | undefined } = {}
) => {
  const mx = useMatrixClient();
  const store = useStore();
  const { t } = useTranslation();
  const { rooms: conversationRooms, directIds, parents, visibleIds } = useConversationRooms(scope);
  const rawDirects = useMDirectContent();
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);
  const roomById = useMemo(
    () => new Map(conversationRooms.map((room) => [room.roomId, room])),
    [conversationRooms]
  );
  const orderedRoomIds = useMemo(() => [...roomById.keys()], [roomById]);
  const [catalogVersion, bumpCatalogVersion] = useState(0);
  const [metaVersion, bumpMetaVersion] = useState(0);
  const [standalone, setStandalone] = useState(() => new Map<string, StandaloneRoomEntries>());
  const standaloneCache = useRef(standalone);
  const [returnRead, setReturnRead] = useState<{
    frame: ReturnFrame;
    rooms: typeof roomById;
    passive: boolean;
    audits: Array<[Room, MatrixEvent]>;
  }>();
  const frame =
    !indexOnly && resolveReturn && roomById.get(resolveReturn.room.roomId) === resolveReturn.room
      ? resolveReturn
      : undefined;
  if (!frame && returnRead) setReturnRead(undefined);
  if (
    frame &&
    (returnRead?.frame !== frame || returnRead.rooms !== roomById || returnRead.passive !== passive)
  ) {
    // A parked or remounted list can lack already synced standalones. Publish current local
    // evidence before children place the saved viewport or capture the outgoing slot.
    const audits: Array<[Room, MatrixEvent]> = [];
    const next = readStandalone(
      standalone,
      roomById,
      orderedRoomIds,
      mx.getSafeUserId(),
      (room, event) => {
        if (!passive && isSilentRunAuditCandidate(event.event)) audits.push([room, event]);
      }
    );
    setStandalone(next);
    setReturnRead({ frame, rooms: roomById, passive, audits });
  }
  useLayoutEffect(() => {
    standaloneCache.current = standalone;
  }, [standalone]);
  const catalogDirtyOnReveal = useRef(false);
  const trustVersion = useAgentTrustVersion();
  const [roomReads, refreshCheckpoint] = useReducer(
    (versions: ReadonlyMap<string, number>, id: string) =>
      new Map(versions).set(id, (versions.get(id) ?? 0) + 1),
    new Map<string, number>()
  );
  const roomsById = useMemo(() => {
    void [catalogVersion, trustVersion];
    return buildRoomCatalog({
      mx,
      rooms: conversationRooms,
      directIds,
      parents,
      visibleIds: visibleIdSet,
      mDirect: rawDirects,
      dmLabel: (name) => t('allThreads.badge.dm', { name }),
      agentLabel: (name) => t('allThreads.badge.agent', { name }),
    });
  }, [
    catalogVersion,
    conversationRooms,
    directIds,
    mx,
    parents,
    rawDirects,
    t,
    trustVersion,
    visibleIdSet,
  ]);
  const rooms = useMemo(() => [...roomsById.values()], [roomsById]);
  const hasMindroomAgents = useMemo(() => {
    void trustVersion;
    void metaVersion;
    return (
      rooms.some((item) => item.kind === 'agent-dm') ||
      conversationRooms.some((room) => hasActiveRoomMindroomAgent(room))
    );
  }, [conversationRooms, metaVersion, rooms, trustVersion]);
  const latest = useLatestRef({
    roomById,
    visibleIdSet,
    directIds,
    rawDirects,
    roomsById,
    returnRead,
  });
  const onDirectSummary = useRef<(room: Room) => void>(undefined);

  const refreshStandalone = useCallback(
    (rooms: ReadonlyMap<string, Room>, refreshIds: Iterable<string>, userId: string) => {
      if (indexOnly) return;
      const next = readStandalone(
        standaloneCache.current,
        rooms,
        refreshIds,
        userId,
        decryptAuditRoot
      );
      standaloneCache.current = next;
      setStandalone(next);
    },
    [indexOnly]
  );
  const nextExpiryTs = useMemo(() => {
    if (passive || indexOnly) return undefined;
    return nextSnoozeWakeTs(
      Array.from(standalone.values(), (s) => s.nextScheduleExpiryTs),
      -Infinity
    );
  }, [indexOnly, passive, standalone]);
  const refreshExpired = useCallback(() => {
    const now = Date.now();
    const due: string[] = [];
    standaloneCache.current.forEach(({ nextScheduleExpiryTs }, roomId) => {
      if (nextScheduleExpiryTs !== undefined && nextScheduleExpiryTs <= now) due.push(roomId);
    });
    if (due.length) refreshStandalone(latest.current.roomById, due, mx.getSafeUserId());
  }, [latest, mx, refreshStandalone]);
  useWorkflowDeadline(refreshExpired, nextExpiryTs);

  useEffect(() => {
    if (passive && indexOnly) return undefined;
    const myUserId = mx.getSafeUserId();
    const dirtyRoomIds = new Set<string>();
    const changedDirects = new Set<string>();
    let metadataDirty = false;
    let catalogDirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const current = latest.current;
      const classificationChanged = [...changedDirects].some((id) => {
        const room = current.roomById.get(id);
        if (!room || !current.directIds.has(id)) return false;
        const isAgent = getThreadRoomKind(room, true, current.rawDirects) === 'agent-dm';
        return isAgent !== (current.roomsById.get(id)?.kind === 'agent-dm');
      });
      if (metadataDirty) bumpMetaVersion((version) => version + 1);
      if (catalogDirty || classificationChanged) bumpCatalogVersion((version) => version + 1);
      metadataDirty = false;
      catalogDirty = false;
      changedDirects.clear();
      if (dirtyRoomIds.size === 0) return;
      const presentIds = [...dirtyRoomIds].filter((id) => current.roomById.has(id));
      dirtyRoomIds.clear();
      if (presentIds.length > 0) refreshStandalone(current.roomById, presentIds, myUserId);
    };
    // Batch bursts without starving refreshes when events keep arriving.
    const schedule = () => {
      timer ??= setTimeout(flush, DEBOUNCE_MS);
    };
    const dirtyRoom = (id: string | undefined) => {
      if (indexOnly || !id || !latest.current.roomById.has(id)) return;
      dirtyRoomIds.add(id);
      schedule();
    };
    const onTimelineEvent = (
      event: MatrixEvent,
      room?: Room,
      _start?: boolean,
      removed?: boolean
    ) => {
      const id = room?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.roomById.has(id)) return;
      const target = room ?? latest.current.roomById.get(id);
      if (
        target &&
        (removed ||
          shouldRescanTimeline(event, target, store.get(crossRoomThreadIndexAtom).entries))
      ) {
        dirtyRoom(id);
      }
    };
    const onReset = (room?: Room) => {
      if (!room || !latest.current.roomById.has(room.roomId)) return;
      metadataDirty = true;
      dirtyRoom(room.roomId);
      schedule();
    };
    const onReceipt = (event: MatrixEvent, room: Room) => {
      const id = room.roomId;
      if (!latest.current.roomById.has(id)) return;
      const threads = receiptThreadIds(event, myUserId);
      if (threads?.length !== 0) refreshCheckpoint(id);
      if (!passive && !threads) dirtyRoom(id);
    };
    const onRedaction = (event: MatrixEvent, room: Room) =>
      dirtyRoom(room?.roomId ?? event.getRoomId?.());
    const onName = (room: Room) => {
      if (!room || !latest.current.visibleIdSet.has(room.roomId)) return;
      catalogDirty = true;
      schedule();
    };
    const onMembers = (event: MatrixEvent, state: RoomState) => {
      const id = state?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.roomById.has(id)) return;
      metadataDirty = true;
      if (latest.current.directIds.has(id)) changedDirects.add(id);
      schedule();
    };
    const onState = (event: MatrixEvent, state: RoomState) => {
      const id = state?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.visibleIdSet.has(id)) return;
      const type = event.getType();
      if (!indexOnly && type === (StateEvent.RoomEncryption as string)) refreshCheckpoint(id);
      if (passive) return;
      if (type === (StateEvent.RoomCanonicalAlias as string) && event.getStateKey() === '') {
        catalogDirty = true;
        schedule();
      }
      if (!latest.current.roomById.has(id)) return;
      if (ROOT_STATE_TYPES.has(type)) {
        metadataDirty = true;
        dirtyRoom(id);
      }
      if (isAgentTrustStateEvent(type)) {
        dirtyRoom(id);
        if (latest.current.directIds.has(id)) changedDirects.add(id);
        metadataDirty = true;
        schedule();
      }
    };
    const onDecrypted = (event: MatrixEvent) => onTimelineEvent(event);
    const onLocalEcho = (event: MatrixEvent, room: Room) => onTimelineEvent(event, room);

    // Checkpoint-only rows also hear thread receipts and encryption changes while parked.
    if (!indexOnly) mx.on(RoomEvent.Receipt, onReceipt);
    const stopReceiptProof = indexOnly
      ? undefined
      : onReceiptProofHydrated(mx, (roomId) => {
          if (!latest.current.roomById.has(roomId)) return;
          refreshCheckpoint(roomId);
          if (!passive) dirtyRoom(roomId);
        });
    mx.on(RoomStateEvent.Events, onState);
    const stopReadEvents = () => {
      if (!indexOnly) mx.removeListener(RoomEvent.Receipt, onReceipt);
      stopReceiptProof?.();
      mx.removeListener(RoomStateEvent.Events, onState);
    };
    if (passive) return stopReadEvents;
    onDirectSummary.current = (room) => {
      const current = latest.current;
      const id = room.roomId;
      if (!current.directIds.has(id) || current.roomById.get(id) !== room) return;
      changedDirects.add(id);
      schedule();
    };
    const stopTrust = indexOnly
      ? undefined
      : subscribeAgentTrust((roomId) => {
          if (roomId === undefined) latest.current.roomById.forEach((_room, id) => dirtyRoom(id));
          else dirtyRoom(roomId);
        }, mx);
    if (catalogDirtyOnReveal.current) {
      catalogDirty = true;
      metadataDirty = true;
      if (!indexOnly && !latest.current.returnRead)
        latest.current.roomById.forEach((_room, id) => dirtyRoomIds.add(id));
      flush();
    }
    catalogDirtyOnReveal.current = false;
    mx.on(RoomEvent.Name, onName);
    mx.on(RoomEvent.TimelineReset, onReset);
    mx.on(RoomStateEvent.Members, onMembers);
    if (!indexOnly) {
      mx.on(RoomEvent.Timeline, onTimelineEvent);
      mx.on(RoomEvent.LocalEchoUpdated, onLocalEcho);
      mx.on(RoomEvent.Redaction, onRedaction);
      mx.on(RoomEvent.RedactionCancelled, onRedaction);
      mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    }
    const unsubscribePendingTags = indexOnly
      ? undefined
      : subscribePendingThreadTags((room) => {
          const { roomId } = room;
          const { roomById } = latest.current;
          if (roomById.get(roomId) !== room || mx.getRoom(roomId) !== room) return;
          dirtyRoomIds.delete(roomId);
          bumpMetaVersion((version) => version + 1);
          refreshStandalone(roomById, [roomId], myUserId);
        });
    return () => {
      unsubscribePendingTags?.();
      stopTrust?.();
      catalogDirtyOnReveal.current = true;
      onDirectSummary.current = undefined;
      clearTimeout(timer);
      mx.removeListener(RoomEvent.Name, onName);
      mx.removeListener(RoomEvent.TimelineReset, onReset);
      mx.removeListener(RoomStateEvent.Members, onMembers);
      stopReadEvents();
      if (!indexOnly) {
        mx.removeListener(RoomEvent.Timeline, onTimelineEvent);
        mx.removeListener(RoomEvent.LocalEchoUpdated, onLocalEcho);
        mx.removeListener(RoomEvent.Redaction, onRedaction);
        mx.removeListener(RoomEvent.RedactionCancelled, onRedaction);
        mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      }
    };
  }, [indexOnly, latest, mx, passive, refreshStandalone, store]);

  useEffect(() => {
    if (!passive && returnRead) {
      for (const [room, event] of returnRead.audits) decryptAuditRoot(room, event);
    }
  }, [passive, returnRead]);

  // New catalog rooms are scanned once; metadata changes and index updates don't rescan them.
  useEffect(() => {
    // Outside does not subscribe to standalone updates and cannot reuse this snapshot.
    if (indexOnly) {
      if (standaloneCache.current.size) {
        const empty = new Map<string, StandaloneRoomEntries>();
        standaloneCache.current = empty;
        setStandalone(empty);
      }
      return;
    }
    if (passive) return;
    const previous = standaloneCache.current;
    const missing = conversationRooms.filter((room) => previous.get(room.roomId)?.room !== room);
    if (missing.length === 0 && previous.size === roomById.size) return;
    refreshStandalone(
      roomById,
      missing.map((room) => room.roomId),
      mx.getSafeUserId()
    );
  }, [conversationRooms, indexOnly, mx, passive, refreshStandalone, roomById]);

  // The SDK emits Summary on the room, not on the client.
  useEffect(() => {
    if (passive) return undefined;
    const cleanups: (() => void)[] = [];
    roomById.forEach((room, id) => {
      if (!directIds.has(id)) return;
      if (typeof room.on !== 'function' || typeof room.removeListener !== 'function') return;
      const onSummary = () => onDirectSummary.current?.(room);
      room.on(RoomEvent.Summary, onSummary);
      cleanups.push(() => room.removeListener(RoomEvent.Summary, onSummary));
    });
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [directIds, passive, roomById]);

  return {
    rooms,
    roomsById,
    roomById,
    conversationRooms,
    orderedRoomIds,
    visibleIds,
    parents,
    hasMindroomAgents,
    metaVersion,
    checkpointVersion: { metadata: metaVersion + trustVersion, roomReads },
    standalone,
    standalonesReady: conversationRooms.every((room) => standalone.get(room.roomId)?.room === room),
  };
};
