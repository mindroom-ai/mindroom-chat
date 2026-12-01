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
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { getSerializedReplacementEventId } from '../matrix/editEvent';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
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
  redactions: number;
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
  events,
  ownEvents,
  prefixEvents,
  prefixEdits,
  prefixUnavailable,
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
  events: MatrixEvent[];
  ownEvents: MatrixEvent[];
  prefixEvents: MatrixEvent[];
  prefixEdits?: MatrixEvent[];
  prefixUnavailable?: boolean;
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
  const redactions = current?.redactions ?? 0;
  const loaded = current?.status === 'loaded' ? current.history : undefined;
  const canReadPrefixEvent = (event: MatrixEvent) =>
    !!resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId);
  const prefixBlocked =
    !!prefixUnavailable ||
    (loaded?.prefix?.events ?? prefixEvents).some((event) => !canReadPrefixEvent(event));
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
      request.current = { ...held, status: 'invalidated', redactions: held.redactions + 1 };
      changed();
    };
    mx.on(ClientEvent.Event, onRedaction);
    return () => {
      mx.off(ClientEvent.Event, onRedaction);
    };
  }, [changed, full, mx, room.roomId]);

  const prefixRooms = useMemo(
    () => [
      ...new Set(
        [...prefixEvents, ...(prefixEdits ?? [])].map((event) => event.getRoomId() ?? room.roomId)
      ),
    ],
    [prefixEvents, prefixEdits, room.roomId]
  );
  const accessibleRooms = prefixBlocked
    ? prefixRooms.filter((id) => resolveHopRoom(mx, room, id)).join(' ')
    : '';
  const [accessiblePrefix, accessibleEdits] = useMemo(() => {
    if (!prefixBlocked) return [prefixEvents, prefixEdits] as const;
    const ids = new Set(accessibleRooms.split(' '));
    const accessible = (event: MatrixEvent) => ids.has(event.getRoomId() ?? room.roomId);
    return [prefixEvents.filter(accessible), prefixEdits?.filter(accessible)] as const;
  }, [accessibleRooms, prefixBlocked, prefixEdits, prefixEvents, room.roomId]);
  const costEvents = useMemo(() => {
    if (prefixBlocked) return [...accessiblePrefix, ...ownEvents];
    if (!full) return events;
    const prefix = history.prefixComplete ? accessiblePrefix : (full.prefix?.events ?? []);
    return [...prefix, ...mergeThreadHistoryEvents(full.own, ownEvents, thread?.events ?? [])];
  }, [accessiblePrefix, events, full, history.prefixComplete, ownEvents, prefixBlocked, thread]);
  const getTimelineSet = useMemo(
    () =>
      createCostTimelineSetReader(mx, room, [
        ...(full?.own.edits ?? []),
        ...(full?.prefix?.edits ?? accessibleEdits ?? []),
      ]),
    [accessibleEdits, full, mx, room]
  );
  const cost = useThreadConversationCostSummary(costEvents, {
    history: full
      ? { sdkLoaded: true, canPaginateBack: false, hasMoreCachedBack: false }
      : {
          ...history,
          prefixComplete: !prefixBlocked && history.prefixComplete,
          sdkLoaded: history.sdkLoaded && redactions === 0,
        },
    ignoredUserIds,
    viewerId,
    getTimelineSet,
  });
  const sources = useLatestRef({ mx, sessionId, scheduler, liveEvents: ownEvents });
  const view = useLatestRef({
    enabled,
    inWindow,
    prefixBlocked,
    complete: isThreadHistoryComplete(history),
  });
  const loadFullCost = useCallback(
    async ({ force = false } = {}) => {
      // A redaction wakes mounted Reply Details. A failed read only retries on reopen or click.
      const previous = view.current.inWindow(request.current) ? request.current : undefined;
      const revalidate = redactions > 0;
      if (
        !view.current.enabled ||
        view.current.prefixBlocked ||
        previous?.status === 'loading' ||
        previous?.status === 'loaded' ||
        previous?.status === 'unavailable' ||
        (!force && !revalidate && view.current.complete)
      )
        return;
      const lease = commands.captureLease();
      if (!lease) return;
      const pending: Request = { lease, liveTimeline, sessionId, status: 'loading', redactions };
      request.current = pending;
      changed();
      const isCurrent = () =>
        request.current === pending &&
        view.current.inWindow(pending) &&
        !view.current.prefixBlocked;
      const result = await readThreadConversationHistory({
        ...sources.current,
        room,
        threadId,
        isCurrent,
        revalidate,
      }).catch(() => undefined);
      if (!isCurrent()) return;
      request.current =
        result?.own.complete && result.prefix?.complete
          ? { ...pending, status: 'loaded', history: result, redactions: 0 }
          : {
              ...pending,
              status:
                result?.own.unavailable || result?.prefix?.unavailable ? 'unavailable' : 'failed',
            };
      changed();
    },
    [changed, commands, liveTimeline, redactions, room, sessionId, sources, threadId, view]
  );
  const loading = !prefixBlocked && current?.status === 'loading';
  const failed = !prefixBlocked && current?.status === 'failed';
  const unavailable = prefixBlocked || current?.status === 'unavailable';
  return useMemo(
    () => ({
      cost,
      loading,
      failed,
      unavailable,
      loadFullCost: enabled ? loadFullCost : undefined,
    }),
    [cost, enabled, failed, loadFullCost, loading, unavailable]
  );
};
