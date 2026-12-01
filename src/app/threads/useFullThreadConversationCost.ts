import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ClientEvent,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { BackfillScheduler } from '../event-store/engine';
import {
  isThreadHistoryComplete,
  type ThreadSummaryHistory,
} from '../event-store/threads/threadSummaryTimeline';
import { useThreadConversationCostSummary } from '../event-store/threads/useThreadConversationCost';
import { eventBelongsToThread } from '../event-store/threads/threadUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { getSerializedReplacementEventId } from '../matrix/editEvent';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import type { ThreadForkPrefix } from './fork/loadThreadForkPrefix';
import { mergeThreadHistoryEvents, resolveHopRoom } from './fork/loadThreadHistory';
import {
  createCostTimelineSetReader,
  readThreadConversationHistory,
  type ConversationHistory,
} from './loadFullThreadConversationCost';
import type { ThreadSessionCommands, ThreadOpenLease } from './open/threadSessionTypes';

type Request = {
  lease: ThreadOpenLease;
  liveTimeline?: EventTimeline;
  sessionId?: string;
  revalidate: boolean;
} & (
  | { status: 'loading' | 'failed' | 'unavailable' | 'invalidated' }
  | { status: 'loaded'; history: ConversationHistory }
);

/** Owns the cost view separately from the thread's rendered scroll window. */
export const useFullThreadConversationCost = ({
  mx,
  room,
  threadId,
  sessionId,
  scheduler,
  viewerId,
  ignoredUserIds,
  history,
  ownEvents,
  prefixEvents,
  prefixEdits,
  prefixUnavailable,
  prefixServerHeads,
  commands,
  enabled,
}: {
  mx: MatrixClient;
  room: Room;
  threadId: string;
  sessionId?: string;
  scheduler: BackfillScheduler;
  viewerId?: string;
  ignoredUserIds: ReadonlySet<string>;
  history: ThreadSummaryHistory;
  ownEvents: MatrixEvent[];
  prefixEvents: MatrixEvent[];
  prefixEdits?: MatrixEvent[];
  prefixUnavailable?: boolean;
  prefixServerHeads?: ThreadForkPrefix['serverHeads'];
  commands: Pick<ThreadSessionCommands, 'captureLease' | 'isCurrent'>;
  enabled: boolean;
}) => {
  const thread = room.getThread(threadId);
  const threadLiveTimeline = () =>
    room.getThread(threadId)?.getUnfilteredTimelineSet().getLiveTimeline();
  const liveTimeline = threadLiveTimeline();
  const request = useRef<Request>(undefined);
  const [, changed] = useForceUpdate();
  const inWindow = (value: Request | undefined): value is Request =>
    !!value &&
    commands.isCurrent(value.lease) &&
    value.liveTimeline === threadLiveTimeline() &&
    value.sessionId === sessionId;
  const current = enabled && inWindow(request.current) ? request.current : undefined;
  const revalidate = current?.revalidate === true;
  const loaded = current?.status === 'loaded' ? current.history : undefined;
  const prefixBlocked =
    !!prefixUnavailable ||
    (loaded?.prefix?.events ?? prefixEvents).some(
      (event) => !resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId)
    );
  const full = prefixBlocked ? undefined : loaded;
  useEffect(() => {
    if (!prefixBlocked) return;
    request.current = undefined;
  }, [prefixBlocked]);
  useEffect(() => {
    if (!full) return undefined;
    const prefix = full.prefix?.events ?? [];
    const rooms = new Set([room.roomId, ...prefix.map((event) => event.getRoomId())]);
    const ids = new Set([
      ...[...full.own.events, ...prefix].flatMap((event) => [
        event.getId(),
        getAppliedEdit(event)?.getId(),
        getSerializedReplacementEventId(event),
      ]),
      ...[...(full.own.edits ?? []), ...(full.prefix?.edits ?? [])].map((edit) => edit.getId()),
    ]);
    const onRedaction = (event: MatrixEvent) => {
      const held = request.current;
      if (
        held?.status !== 'loaded' ||
        held.history !== full ||
        !event.isRedaction() ||
        !rooms.has(event.getRoomId())
      )
        return;
      const target = event.getAssociatedId();
      if (target && !ids.has(target)) return;
      request.current = { ...held, status: 'invalidated', revalidate: true };
      changed();
    };
    mx.on(ClientEvent.Event, onRedaction);
    return () => {
      mx.off(ClientEvent.Event, onRedaction);
    };
  }, [changed, full, mx, room.roomId]);

  const accessibleRooms = prefixBlocked
    ? [
        ...new Set(
          [...prefixEvents, ...(prefixEdits ?? [])].map((event) => event.getRoomId() ?? room.roomId)
        ),
      ]
        .filter((id) => resolveHopRoom(mx, room, id))
        .join(' ')
    : '';
  const [accessiblePrefix, accessibleEdits] = useMemo(() => {
    if (!prefixBlocked) return [prefixEvents, prefixEdits] as const;
    const ids = new Set(accessibleRooms.split(' '));
    const accessible = (event: MatrixEvent) => ids.has(event.getRoomId() ?? room.roomId);
    return [prefixEvents.filter(accessible), prefixEdits?.filter(accessible)] as const;
  }, [accessibleRooms, prefixBlocked, prefixEdits, prefixEvents, room.roomId]);
  const ownThreadOnly = useMemo(
    () => ownEvents.filter((event) => eventBelongsToThread(event, threadId)),
    [ownEvents, threadId]
  );
  const sdkEvents = thread?.events;
  const costEvents = useMemo(() => {
    if (!full) return [...accessiblePrefix, ...ownThreadOnly];
    const prefix = history.prefixComplete ? accessiblePrefix : (full.prefix?.events ?? []);
    const sdkThreadOnly = sdkEvents?.filter((event) => eventBelongsToThread(event, threadId)) ?? [];
    return [...prefix, ...mergeThreadHistoryEvents(full.own, ownThreadOnly, sdkThreadOnly)];
  }, [accessiblePrefix, full, history.prefixComplete, ownThreadOnly, sdkEvents, threadId]);
  const getTimelineSet = useMemo(
    () =>
      createCostTimelineSetReader(
        mx,
        room,
        full?.own,
        full?.prefix ?? { edits: accessibleEdits, serverHeads: prefixServerHeads }
      ),
    [accessibleEdits, full, mx, prefixServerHeads, room]
  );
  const historyComplete = isThreadHistoryComplete(history);
  const cost = useThreadConversationCostSummary(costEvents, {
    historyComplete: !!full || (!prefixBlocked && !revalidate && historyComplete),
    ignoredUserIds,
    viewerId,
    getTimelineSet,
  });
  const view = useLatestRef({
    sources: { mx, sessionId, scheduler, liveEvents: ownThreadOnly },
    enabled,
    inWindow,
    prefixBlocked,
    historyComplete,
  });
  const loadFullCost = useCallback(
    async ({ force = false } = {}) => {
      // A redaction wakes mounted Reply Details. A failed read only retries on reopen or click.
      const previous = view.current.inWindow(request.current) ? request.current : undefined;
      if (
        !view.current.enabled ||
        view.current.prefixBlocked ||
        previous?.status === 'loading' ||
        previous?.status === 'loaded' ||
        previous?.status === 'unavailable' ||
        (!force && !revalidate && view.current.historyComplete)
      )
        return;
      const lease = commands.captureLease();
      if (!lease) return;
      const pending: Request = { lease, liveTimeline, sessionId, status: 'loading', revalidate };
      request.current = pending;
      changed();
      const isCurrent = () =>
        request.current === pending &&
        view.current.inWindow(pending) &&
        !view.current.prefixBlocked;
      const result = await readThreadConversationHistory({
        ...view.current.sources,
        room,
        threadId,
        isCurrent,
        revalidate,
      }).catch(() => undefined);
      if (!isCurrent()) return;
      request.current =
        result?.own.complete && result.prefix?.complete
          ? { ...pending, status: 'loaded', history: result, revalidate: false }
          : {
              ...pending,
              status:
                result?.own.unavailable || result?.prefix?.unavailable ? 'unavailable' : 'failed',
            };
      changed();
    },
    [changed, commands, liveTimeline, revalidate, room, sessionId, threadId, view]
  );
  const status = prefixBlocked ? 'unavailable' : current?.status;
  return useMemo(
    () => ({
      cost,
      status:
        status === 'loaded' ||
        status === 'invalidated' ||
        (status === 'failed' && cost?.historyComplete)
          ? undefined
          : status,
      loadFullCost: enabled ? loadFullCost : undefined,
    }),
    [cost, enabled, loadFullCost, status]
  );
};
