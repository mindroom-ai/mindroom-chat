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
  EventType,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
  type RoomStateEventHandlerMap,
} from 'matrix-js-sdk';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import { subscribeAllThreadsInvalidation } from '../../event-store/cache/eventRepository';
import { createSessionId } from '../../matrix/session/sessions';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { nextSnoozeWakeTs } from '../../event-store/threads/threadSnooze';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { matchesEnum } from '../../lib/matchesEnum';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  memberPresentation,
  samePresentation,
} from '../../matrix/hooks/useRoomMemberPresentationVersion';
import { onReceiptProofHydrated } from '../../matrix/receiptReadTs';
import {
  MINDROOM_ACTIVE_RUNS_EVENT,
  onActiveRunsLive,
} from '../../matrix/protocol/activeRunsContract';
import {
  hasActiveRoomMindroomAgent,
  subscribeAgentTrust,
} from '../../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isAgentTrustStateEvent } from '../../matrix/protocol/roomAgentTrust';
import { isAiRunStreaming } from '../../matrix/protocol/aiRun';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { SCHEDULED_TASK_EVENT_TYPES } from '../../matrix/protocol/scheduledTaskContract';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { isJoined } from '../../matrix/state/roomList';
import { StateEvent } from '../../matrix/types/room';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  buildRoomCatalog,
  getThreadRoomKind,
  isRoomCatalogCurrent,
  useConversationRooms,
  type AllThreadsScope,
} from './roomCatalog';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import {
  hasAcceptedStandaloneDemand,
  peekStandaloneRoom,
  reconcileStandaloneRoom,
  type StandaloneRoomEntries,
} from './standaloneThreadEntries';

type Discovery = ReadonlyMap<string, StandaloneRoomEntries>;
const NO_DISCOVERY: Discovery = new Map();

type DiscoveryBatch = {
  activation: { mx: MatrixClient };
  entries: Discovery;
  roomById: ReadonlyMap<string, Room>;
  phase: 'accepted' | 'parked' | 'pending';
};

const sameDiscovery = (before: Discovery, next: Discovery) =>
  before.size === next.size && [...next].every(([id, result]) => before.get(id) === result);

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

/** A single client subscription tracks only the rooms in this overview. */
export const useAllThreadsRooms = (
  scope: AllThreadsScope,
  passive = false,
  { indexOnly = false }: { indexOnly?: boolean } = {}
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
  const engine = useOptionalSyncEngine();
  const myUserId = mx.getSafeUserId();
  const space = scope.kind === 'space' ? scope.space : undefined;
  const activation = useMemo(
    () => ({ mx, myUserId, passive, indexOnly, space, engine }),
    [mx, myUserId, passive, indexOnly, space, engine]
  );
  const discovers = !passive && !indexOnly;
  const [batch, setBatch] = useState<DiscoveryBatch>();
  const ownBatch = discovers && batch?.activation === activation ? batch : undefined;
  // Pending offers belong to the mounted screen, not a replayable layout subscription.
  const audits = useRef<Map<MatrixEvent, readonly [Room, () => boolean]>>(undefined);
  type Connection = {
    activation: typeof activation;
    batch?: DiscoveryBatch | undefined;
    reconcile: (ids?: Iterable<string>) => void;
  };
  const connection = useRef<Connection>(undefined);
  const active = connection.current;
  const connected = active?.activation === activation;
  const warm = discovers && !connected && hasAcceptedStandaloneDemand(mx, myUserId);
  const previous =
    !indexOnly && batch?.activation.mx === mx && (passive || batch.activation === activation)
      ? batch.entries
      : NO_DISCOVERY;
  // A screen can peek once for a complete warm input, but only a live subscription can accept it.
  const peeked = useMemo(() => {
    if (!warm) return undefined;
    const now = Date.now();
    const entries = new Map<string, StandaloneRoomEntries>();
    for (const [id, room] of roomById) {
      const result = room.client === mx && peekStandaloneRoom(room, myUserId, now);
      if (!result) return undefined;
      entries.set(id, result);
    }
    return sameDiscovery(previous, entries) ? previous : entries;
  }, [mx, myUserId, previous, roomById, warm]);
  const discoveryPending = warm
    ? peeked === undefined
    : !!ownBatch && ownBatch.phase !== 'accepted';
  const standalone = discoveryPending ? NO_DISCOVERY : (peeked ?? previous);
  const isDiscoveryCurrent = useCallback(() => {
    if (discoveryPending) return false;
    if (!discovers) return true;
    const active = connection.current;
    return (
      active?.activation === activation &&
      active.batch?.entries === standalone &&
      active.batch.roomById === roomById &&
      active.batch.phase === 'accepted'
    );
  }, [activation, discovers, discoveryPending, roomById, standalone]);
  // Parking is only for an opening, not a change to the rooms of a connected list.
  const listActivationPending = warm || ownBatch?.phase === 'parked';
  const nextExpiryTs = useMemo(() => {
    if (!discovers) return undefined;
    return nextSnoozeWakeTs(
      Array.from(standalone.values(), (s) => s.nextExpiryTs),
      -Infinity
    );
  }, [discovers, standalone]);
  const refreshExpired = useCallback(() => {
    const active = connection.current;
    const now = Date.now();
    const expired: string[] = [];
    active?.batch?.entries.forEach(({ nextExpiryTs }, id) => {
      if (nextExpiryTs !== undefined && nextExpiryTs <= now) expired.push(id);
    });
    if (expired.length) active?.reconcile(expired);
  }, []);
  useWorkflowDeadline(refreshExpired, nextExpiryTs);
  const observedConnection = useRef(false);
  const trustVersion = useAgentTrustVersion();
  const [roomReads, refreshCheckpoint] = useReducer(
    (versions: ReadonlyMap<string, number>, id: string) =>
      new Map(versions).set(id, (versions.get(id) ?? 0) + 1),
    new Map<string, number>()
  );
  const roomsById = useMemo(() => {
    void [activation, catalogVersion, trustVersion];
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
    activation,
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
  const input = { roomById, visibleIdSet, directIds, rawDirects, roomsById, standalone, ownBatch };
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  const onDirectSummary = useRef<(room: Room) => void>(undefined);

  useLayoutEffect(() => {
    if (passive && indexOnly) return undefined;
    const dirtyRoomIds = new Set<string>();
    const changedDirects = new Set<string>();
    type MemberReplay = readonly [ReturnType<typeof memberPresentation>, number];
    const memberReplays = new WeakMap<RoomState, WeakMap<RoomMember, MemberReplay>>();
    let metadataDirty = false;
    let catalogDirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconcile = (requested?: Iterable<string>) => {
      if (connection.current !== active) return;
      const { roomById: rooms, standalone } = latest.current;
      const held = active.batch;
      const base = held?.entries ?? standalone;
      const ids = requested && held?.phase === 'accepted' ? [...requested] : [...rooms.keys()];
      const parked = held ? held.phase === 'parked' : hasAcceptedStandaloneDemand(mx, myUserId);
      const publish = (entries: Discovery, phase: DiscoveryBatch['phase']) => {
        const next = { activation, entries, roomById: rooms, phase };
        active.batch = next;
        setBatch(next);
      };
      // A failed check never acknowledges obsolete work. Retry once with fresh evidence, not a
      // timer loop. A later producer notification or demand retries a still-revoked room.
      for (let attempt = 0; attempt < 2; attempt++) {
        const entries = new Map(base);
        for (const [id, result] of entries) if (rooms.get(id) !== result.room) entries.delete(id);
        const now = Date.now();
        let complete = true;
        for (const id of ids) {
          dirtyRoomIds.delete(id);
          const room = rooms.get(id);
          if (!room) continue;
          const result =
            room.client === mx &&
            reconcileStandaloneRoom(room, myUserId, now, (event, current) => {
              (audits.current ??= new Map()).set(event, [room, current]);
            });
          if (result) entries.set(id, result);
          else {
            // Storage invalidation can precede React's room set update, but a joined replacement
            // still needs discovery for its exact SDK Room.
            const stored = mx.getRoom(id);
            if (room.client === mx && (!stored || !isJoined(stored))) entries.delete(id);
            else complete = false;
          }
        }
        if (connection.current !== active || latest.current.roomById !== rooms) return;
        if (!complete || ids.some((id) => dirtyRoomIds.has(id))) continue;
        const stable = sameDiscovery(base, entries) ? base : entries;
        if (held?.roomById === rooms && stable === held.entries && held.phase === 'accepted')
          return;
        return publish(stable, 'accepted');
      }
      publish(base, parked ? 'parked' : 'pending');
    };
    const active: Connection = { activation, reconcile };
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
      if (!indexOnly && dirtyRoomIds.size) reconcile(dirtyRoomIds);
    };
    // Batch bursts without starving refreshes when events keep arriving.
    const schedule = () => {
      timer ??= setTimeout(flush, DEBOUNCE_MS);
    };
    const dirtyRoom = (id: string | undefined) => {
      if (indexOnly || !id || !latest.current.roomById.has(id)) return;
      // The client producers record mutations synchronously, even without this subscriber.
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
      memberReplays.delete(room.currentState);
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
    const onMembers: RoomStateEventHandlerMap[RoomStateEvent.Members] = (event, state, member) => {
      const id = state?.roomId ?? event.getRoomId?.();
      const room = id ? latest.current.roomById.get(id) : undefined;
      if (!room) {
        if (state) memberReplays.delete(state);
        return;
      }
      // Lazy sync repeats the joined sender's event on edits. Only skip a known event whose
      // SDK presentation and role still match. Keep historical, departure and other SDK events live.
      if (
        state &&
        state === room.currentState &&
        member?.membership === 'join' &&
        member.events?.member === event &&
        event.forwardLooking &&
        matchesEnum(event.getType(), EventType.RoomMember) &&
        event.getStateKey() === member.userId &&
        event.getId()
      ) {
        let observed = memberReplays.get(state);
        if (!observed) memberReplays.set(state, (observed = new WeakMap()));
        const next = memberPresentation(member);
        const previous = observed.get(member);
        if (previous && samePresentation(previous[0], next) && previous[1] === member.powerLevel)
          return;
        observed.set(member, [next, member.powerLevel]);
      } else if (member && state === room.currentState) {
        memberReplays.get(state)?.delete(member);
      } else {
        memberReplays.delete(room.currentState);
      }
      metadataDirty = true;
      if (latest.current.directIds.has(room.roomId)) changedDirects.add(room.roomId);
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
    // A cached run can become live without another room state event.
    const stopWaitingForActiveRuns = indexOnly
      ? undefined
      : onActiveRunsLive(mx, () => {
          latest.current.roomById.forEach((_room, id) => dirtyRoom(id));
        });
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
          bumpMetaVersion((version) => version + 1);
          reconcile([roomId]);
        });
    const stopStorage = discovers
      ? subscribeAllThreadsInvalidation(createSessionId(mx.getHomeserverUrl(), myUserId), (id) => {
          if (id !== undefined && !latest.current.roomById.has(id)) return;
          // Let the owner finish revoking the previous evidence before reading the same fence.
          if (id === undefined)
            latest.current.roomById.forEach((_room, id) => dirtyRoomIds.add(id));
          else dirtyRoomIds.add(id);
          queueMicrotask(() => {
            if (dirtyRoomIds.size) reconcile(dirtyRoomIds);
          });
        })
      : undefined;
    connection.current = active;
    // Activity can reconnect layout effects even when React kept the previous render.
    if (observedConnection.current) bumpMetaVersion((version) => version + 1);
    observedConnection.current = true;
    return () => {
      unsubscribePendingTags?.();
      stopTrust?.();
      stopWaitingForActiveRuns?.();
      stopStorage?.();
      connection.current = undefined;
      // Bare Activity can reconnect a held render. Keep its layout parked until rechecked.
      if (discovers)
        setBatch((held) =>
          held?.activation === activation && held.phase !== 'parked'
            ? { ...held, phase: 'parked' }
            : held
        );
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
  }, [activation, discovers, indexOnly, mx, myUserId, passive, store]);

  // The SDK emits Summary on the room, not on the client. Attach both listener sets before
  // checking the rendered catalogue, including on a true remount with no previous connection.
  useLayoutEffect(() => {
    if (passive) return undefined;
    const cleanups: (() => void)[] = [];
    roomById.forEach((room, id) => {
      if (!directIds.has(id)) return;
      if (typeof room.on !== 'function' || typeof room.removeListener !== 'function') return;
      const onSummary = () => onDirectSummary.current?.(room);
      room.on(RoomEvent.Summary, onSummary);
      cleanups.push(() => room.removeListener(RoomEvent.Summary, onSummary));
    });
    if (!isRoomCatalogCurrent(mx, latest.current.roomsById, directIds, latest.current.rawDirects)) {
      bumpCatalogVersion((version) => version + 1);
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [activation, directIds, mx, passive, roomById]);

  // Keep warm reconnects and changes to an active list in layout, but defer the first cold scan.
  useLayoutEffect(() => {
    const active = connection.current;
    if (!discovers || active?.activation !== activation) return;
    const prior = active.batch ?? latest.current.ownBatch;
    if (roomById.size && !prior?.roomById.size && !hasAcceptedStandaloneDemand(mx, myUserId))
      return;
    const accepted = active.batch?.entries;
    active.reconcile(
      accepted && [...roomById.keys()].filter((id) => accepted.get(id)?.room !== roomById.get(id))
    );
  }, [activation, discovers, mx, myUserId, roomById]);

  // A layout attempt owns its exact room set even when the evidence is still pending.
  useEffect(() => {
    const active = connection.current;
    if (
      discovers &&
      active?.activation === activation &&
      latest.current.roomById === roomById &&
      active.batch?.roomById !== roomById
    )
      active.reconcile();
  }, [activation, discovers, roomById]);

  useEffect(() => {
    const active = connection.current;
    if (!ownBatch || ownBatch !== active?.batch || ownBatch.phase !== 'accepted') return;
    for (const [event, [room, current]] of audits.current ?? []) {
      if (connection.current !== active) break;
      audits.current?.delete(event);
      if (latest.current.roomById.get(room.roomId) !== room || !current()) continue;
      // Only try loaded candidates. The SDK owns retries when keys arrive.
      if (event.shouldAttemptDecryption() && mx.getCrypto()) {
        void mx.decryptEventIfNeeded(event).catch(() => undefined);
      }
    }
  }, [mx, ownBatch]);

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
    discoveryPending,
    isDiscoveryCurrent,
    listActivationPending,
    standalonesReady: conversationRooms.every((room) => standalone.get(room.roomId)?.room === room),
  };
};
