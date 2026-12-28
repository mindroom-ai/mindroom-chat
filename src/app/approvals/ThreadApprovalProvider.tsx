import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ClientEvent,
  ConnectionError,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
  ThreadEvent,
} from 'matrix-js-sdk';
import { useAtomValue, useStore } from 'jotai';
import {
  emptyLoadedThreadRows,
  LoadedThreadRowsContext,
} from '../event-store/threads/loadedThreadRows';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  type BackfillScheduler,
  enqueueThreadApprovalBackfill,
  useSyncEngine,
} from '../event-store/engine';
import { buildBackfillJobKey } from '../event-store/engine/backfillScheduler';
import {
  threadApprovalJobKind,
  type ThreadApprovalHistoryError,
} from '../event-store/engine/threadApprovalBackfill';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { useLiveEventArrive } from '../event-store/timeline/roomLiveEventArrive';
import { collectKnownRedactedEventIds } from '../matrix/eventRevision';
import {
  isToolApprovalEvent,
  isUndecryptedApprovalCandidate,
  MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
} from '../matrix/protocol/toolApproval';
import {
  ApprovalAction,
  ApprovalActionState,
  ApprovalResponseContent,
  isApprovalPending,
} from './approvalActions';
import { useApprovalActions } from './useApprovalActions';
import { useApprovalDeadlineClock } from './useApprovalDeadlineClock';
import { hydrateThreadApprovalEvents, mergeThreadApprovalEvents } from './threadApprovalEvents';
import {
  collectThreadApprovals,
  ThreadApprovalRecord,
} from '../matrix/protocol/threadApprovalModel';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';

export type ThreadApprovals = {
  roomId: string;
  threadId: string;
  records: readonly ThreadApprovalRecord[];
  now: number;
  pendingEventIds: ReadonlySet<string>;
  loading: boolean;
  error?: ThreadApprovalHistoryError;
  refresh: () => void;
  ingestTimeline: (events: readonly MatrixEvent[]) => void;
  actions: ReadonlyMap<string, ApprovalActionState>;
  submit: (record: ThreadApprovalRecord, action: ApprovalAction) => Promise<void>;
  focusConversation?: () => void;
};
const Context = createContext<ThreadApprovals | undefined>(undefined);

// Providers of one thread, in the room's page and in another view of it, share its history load
// (the scheduler runs one per thread and purpose, discovery or repair): only the last of them to
// unmount, or to ask again, cancels it.
type HistoryListener = (events: readonly MatrixEvent[]) => void;
const historyWaiters = new WeakMap<BackfillScheduler, Map<string, Set<HistoryListener>>>();
export const useThreadApprovals = () => useContext(Context);

type ThreadApprovalScopeProps = {
  room: Room;
  threadId?: string;
  children: React.ReactNode;
  focusConversation?: () => void;
  /** True while mounted passively during an uncommitted swipe preview; defers history backfill. */
  passive?: boolean;
};

export function ThreadApprovalProvider({
  pendingThreadId,
  ...scope
}: ThreadApprovalScopeProps & { pendingThreadId?: string }) {
  const { room, threadId, children } = scope;
  const [origin, setOrigin] = useState<{ roomId: string; localId: string; confirmedId?: string }>();
  if (pendingThreadId) {
    if (
      origin?.roomId !== room.roomId ||
      origin.localId !== pendingThreadId ||
      origin.confirmedId
    ) {
      setOrigin({ roomId: room.roomId, localId: pendingThreadId });
    }
  } else if (
    origin &&
    (!threadId || origin.roomId !== room.roomId || origin.confirmedId !== threadId)
  ) {
    // Resolve once: subsequent SDK updates need not retain the transaction association.
    const promoted =
      threadId &&
      origin.roomId === room.roomId &&
      !origin.confirmedId &&
      resolveCanonicalThreadRootId(room, origin.localId) === threadId;
    setOrigin(promoted ? { ...origin, confirmedId: threadId } : undefined);
  }
  if (origin) {
    return <ProvisionalThreadApprovalScope key={`${origin.roomId}:${origin.localId}`} {...scope} />;
  }
  return threadId ? (
    <ActiveThreadApprovalProvider
      key={`${room.roomId}:${threadId}`}
      {...scope}
      threadId={threadId}
    />
  ) : (
    <>{children}</>
  );
}

function ProvisionalThreadApprovalScope({
  children,
  threadId,
  passive,
  ...scope
}: ThreadApprovalScopeProps) {
  const inherited = useThreadApprovals();
  const [value, publish] = useState<ThreadApprovals>();
  const [localChildren, setLocalChildren] = useState(children);
  if (!threadId && value) publish(undefined);
  // Keep the last local tree until its owner publishes. Confirmed children get context on their
  // first render, and their timeline can feed the owner before discovery or repair starts.
  const nextLocalChildren = threadId ? (value ? undefined : localChildren) : children;
  if (nextLocalChildren !== localChildren) setLocalChildren(nextLocalChildren);
  return (
    <Context value={value ?? inherited}>
      {threadId && !value ? localChildren : children}
      {threadId && (
        <ActiveThreadApprovalProvider
          {...scope}
          threadId={threadId}
          passive={passive || !value}
          publish={publish}
        />
      )}
    </Context>
  );
}

function ActiveThreadApprovalProvider({
  room,
  threadId,
  children,
  focusConversation,
  passive = false,
  publish,
}: {
  room: Room;
  threadId: string;
  children?: React.ReactNode;
  focusConversation?: () => void;
  passive?: boolean;
  publish?: (value: ThreadApprovals) => void;
}) {
  const mx = useMatrixClient();
  const ignoredUsers = useIgnoredUsers();
  const { scheduler, persist } = useSyncEngine();
  const timelineEvents = useRef<readonly MatrixEvent[]>([]);
  const [history, setHistory] = useState(() =>
    mergeThreadApprovalEvents(
      { events: new Map(), scopedEventIds: new Set() },
      [...room.getLiveTimeline().getEvents(), ...(room.getThread(threadId)?.events ?? [])],
      room.roomId,
      threadId
    )
  );
  // The ref is the source of truth and `history` mirrors it: change it only through `ingest`.
  const historyRef = useRef(history);
  const events = history.events;
  const [loading, setLoading] = useState(true);
  const [discoveryError, setDiscoveryError] = useState<ThreadApprovalHistoryError>();
  const [repairError, setRepairError] = useState<ThreadApprovalHistoryError>();
  const [request, setRequest] = useState<{ revision: number; origins?: MatrixEvent[] }>({
    revision: 0,
  });
  const dockRows = useContext(LoadedThreadRowsContext);
  const store = useStore();
  // Offline, let discovery register for the existing sync recovery instead of waiting for rows.
  const reuseRows =
    request.revision === 0 && !room.hasEncryptionStateEvent() && navigator.onLine !== false
      ? dockRows
      : undefined;
  const rows = useAtomValue(reuseRows ?? emptyLoadedThreadRows);
  const waitForRows =
    !!reuseRows &&
    (rows?.room !== room || rows.threadId !== threadId || rows.complete === undefined);
  const [now, setNow] = useState(Date.now);
  const fetching = useRef(false);
  // Whether the last discovery, or a repair since, failed, so the sync's return asks again.
  const failed = useRef(false);
  const repairedOrigins = useRef(new Set<string>());
  const decryptionStarted = useRef(new WeakSet<MatrixEvent>());
  const viewerId = mx.getUserId() ?? undefined;
  // Only MindRoom sends approval cards; any member can post this event type.
  const trustVersion = useAgentTrustVersion(room.roomId);
  const records = useMemo(() => {
    void trustVersion;
    return collectThreadApprovals([...events.values()], room.roomId, threadId, now).filter(
      (record) =>
        isTrustedMindroomAgent(record.sender, viewerId, room) &&
        !ignoredUsers.includes(record.sender)
    );
  }, [events, room, threadId, now, ignoredUsers, viewerId, trustVersion]);
  // Missing-key failures resolve in the SDK. Retained events own completeness,
  // so late keys and targeted repairs cannot leave a stale or premature success.
  const unreadableHistory = useMemo(() => {
    const retained = [...events.values()];
    const redacted = collectKnownRedactedEventIds(
      room,
      retained.map((event) => event.event)
    );
    return retained.some(
      (event) =>
        event.isDecryptionFailure() &&
        !redacted.has(event.getId() ?? '') &&
        !ignoredUsers.includes(event.getSender() ?? '') &&
        isUndecryptedApprovalCandidate(event)
    );
  }, [events, ignoredUsers, room]);
  const error = discoveryError ?? repairError ?? (unreadableHistory ? 'undecryptable' : undefined);
  const send = useCallback(
    (content: ApprovalResponseContent) =>
      mx.sendEvent(room.roomId, MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT as any, content),
    [mx, room.roomId]
  );
  const { actions, submit } = useApprovalActions(records, threadId, now, send);
  const pendingEventIds = useMemo(
    () =>
      new Set(
        records
          .filter((record) => isApprovalPending(record, actions.get(record.eventId), now))
          .map((record) => record.eventId)
      ),
    [records, actions, now]
  );
  const refresh = useCallback(() => setRequest(({ revision }) => ({ revision: revision + 1 })), []);
  const ingest = useCallback(
    (incoming: readonly MatrixEvent[], fromBackfill = false) => {
      const next = mergeThreadApprovalEvents(
        historyRef.current,
        incoming,
        room.roomId,
        threadId,
        fromBackfill
      );
      if (next === historyRef.current) return;
      historyRef.current = next;
      setHistory(next);
    },
    [room.roomId, threadId]
  );
  const ingestTimeline = useCallback(
    (incoming: readonly MatrixEvent[]) => {
      timelineEvents.current = incoming;
      ingest(incoming);
    },
    [ingest]
  );
  useEffect(() => {
    const repaired = hydrateThreadApprovalEvents(room, history, timelineEvents.current);
    if (repaired.length > 0) persist.persistThreadEventCache(room, threadId, repaired);
  }, [room, threadId, history, persist]);
  useLiveEventArrive(
    room,
    useCallback((event) => ingest([event]), [ingest])
  );
  const decrypted = useCallback((event: MatrixEvent) => ingest([event]), [ingest]);
  useEffect(() => {
    const scan = () =>
      ingest([...room.getLiveTimeline().getEvents(), ...(room.getThread(threadId)?.events ?? [])]);
    // The SDK emits these once per event it adds to a thread, and a scan copies
    // the whole room timeline and thread, so a burst gets one scan per task.
    let queuedScan: ReturnType<typeof setTimeout> | undefined;
    const queueScan = () => {
      queuedScan ??= setTimeout(() => {
        queuedScan = undefined;
        scan();
      }, 0);
    };
    const isRelevantApprovalEvent = (event: MatrixEvent): boolean => {
      if (event.getRoomId() !== room.roomId) return false;
      const type = event.getType();
      if (
        isToolApprovalEvent(event) ||
        type === MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT ||
        isUndecryptedApprovalCandidate(event)
      ) {
        return true;
      }
      const id = event.getId();
      if (id && (historyRef.current.events.has(id) || historyRef.current.scopedEventIds.has(id))) {
        return true;
      }
      const replacement = event.replacingEvent();
      return (
        !!replacement &&
        (isToolApprovalEvent(replacement) ||
          replacement.getType() === MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT)
      );
    };
    const changed = (event: MatrixEvent) => {
      if (!isRelevantApprovalEvent(event)) return;
      ingest([event]);
      queueScan();
    };
    scan();
    room.on(ThreadEvent.New, queueScan);
    room.on(ThreadEvent.Update, queueScan);
    room.on(ThreadEvent.NewReply, queueScan);
    room.on(RoomEvent.TimelineRefresh, refresh);
    mx.on(MatrixEventEvent.Decrypted, decrypted);
    mx.on(MatrixEventEvent.Replaced, changed);
    return () => {
      clearTimeout(queuedScan);
      room.off(ThreadEvent.New, queueScan);
      room.off(ThreadEvent.Update, queueScan);
      room.off(ThreadEvent.NewReply, queueScan);
      room.off(RoomEvent.TimelineRefresh, refresh);
      mx.off(MatrixEventEvent.Decrypted, decrypted);
      mx.off(MatrixEventEvent.Replaced, changed);
    };
  }, [mx, room, threadId, ingest, refresh, decrypted]);
  useEffect(() => {
    const retained = [...events.values()];
    retained.forEach((event) => {
      event.on(MatrixEventEvent.Decrypted, decrypted);
      if (isUndecryptedApprovalCandidate(event) && !decryptionStarted.current.has(event)) {
        decryptionStarted.current.add(event);
        // Bundled edits have no SDK mapper to start decryption. Retention keeps
        // failures visible and subscribed while the SDK waits for room keys.
        void mx.decryptEventIfNeeded(event).catch(() => undefined);
      }
    });
    return () => {
      retained.forEach((event) => event.off(MatrixEventEvent.Decrypted, decrypted));
    };
  }, [mx, events, decrypted]);
  useEffect(() => {
    if (passive || waitForRows) return undefined;
    let active = true;
    const jobs = historyWaiters.get(scheduler) ?? new Map<string, Set<HistoryListener>>();
    historyWaiters.set(scheduler, jobs);
    const kind = threadApprovalJobKind(request.origins);
    const waitKey = buildBackfillJobKey(room.roomId, threadId, kind);
    const waiters = jobs.get(waitKey) ?? new Set<HistoryListener>();
    jobs.set(waitKey, waiters);
    const onEvents: HistoryListener = (batch) => ingest(batch, true);
    waiters.add(onEvents);
    const setRequestError = request.origins ? setRepairError : setDiscoveryError;
    fetching.current = true;
    setLoading(true);
    const loaded = reuseRows && store.get(reuseRows);
    void enqueueThreadApprovalBackfill(
      mx,
      scheduler,
      room.roomId,
      threadId,
      request.origins,
      [...historyRef.current.events.values()],
      {
        loadedReplies:
          loaded?.room === room && loaded.threadId === threadId && loaded.complete
            ? loaded.rows
            : undefined,
        onEvents: (batch) => waiters.forEach((listener) => listener(batch)),
      }
    )
      .then((result) => {
        if (!active) return;
        fetching.current = false;
        result.repairedEventIds.forEach((id) => {
          repairedOrigins.current.add(id);
        });
        ingest(result.events, true);
        // A repair loads too little to prove that a failed discovery recovered; only discovery
        // clears the failure.
        const unloadable = result.error === 'unloadable';
        failed.current = request.origins ? failed.current || unloadable : unloadable;
        setRequestError(result.error);
        // Only complete discovery also proves that earlier repair failures recovered.
        if (!request.origins && !result.error) setRepairError(undefined);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        fetching.current = false;
        failed.current = true;
        // Offline the history is not loaded yet, which is no error: it stays loading until the
        // connection returns.
        if (reason instanceof ConnectionError) return;
        setRequestError('unloadable');
        setLoading(false);
      });
    return () => {
      active = false;
      waiters.delete(onEvents);
      if (waiters.size) return;
      jobs.delete(waitKey);
      scheduler.abort(room.roomId, threadId, kind);
    };
  }, [ingest, mx, passive, request, reuseRows, room, scheduler, store, threadId, waitForRows]);
  useEffect(() => {
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== SyncState.Syncing && failed.current)
        refresh();
    };
    mx.on(ClientEvent.Sync, onSync);
    return () => {
      mx.removeListener(ClientEvent.Sync, onSync);
    };
  }, [mx, refresh]);
  useEffect(() => {
    if (passive || waitForRows) return;
    const origins = [...events]
      .filter(
        ([id, event]) =>
          !repairedOrigins.current.has(id) &&
          !event.isRedacted() &&
          isToolApprovalEvent(event) &&
          event.getOriginalContent().thread_id === threadId &&
          event.getRelation()?.rel_type !== 'm.replace'
      )
      .map(([, event]) => event);
    if (!fetching.current && !repairError && origins.length > 0)
      setRequest(({ revision }) => ({ revision: revision + 1, origins }));
  }, [events, loading, threadId, repairError, passive, waitForRows]);
  useApprovalDeadlineClock(records, now, setNow);
  const value = useMemo(
    () => ({
      roomId: room.roomId,
      threadId,
      records,
      now,
      pendingEventIds,
      loading,
      error,
      refresh,
      ingestTimeline,
      actions,
      submit,
      focusConversation,
    }),
    [
      room.roomId,
      threadId,
      records,
      now,
      pendingEventIds,
      loading,
      error,
      refresh,
      ingestTimeline,
      actions,
      submit,
      focusConversation,
    ]
  );
  useLayoutEffect(() => publish?.(value), [publish, value]);
  return publish ? null : <Context value={value}>{children}</Context>;
}
