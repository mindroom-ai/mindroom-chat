import { useCallback, useMemo, useState } from 'react';
import type { EventTimeline, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import type { BackfillScheduler, EnginePersistFacade } from '../event-store/engine';
import type { ThreadSummaryHistory } from '../event-store/threads/threadSummaryTimeline';
import { useThreadConversationCostSummary } from '../event-store/threads/useThreadConversationCost';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { mergeThreadHistoryEvents, resolveHopRoom } from './fork/loadThreadHistory';
import {
  getCostTimelineSet,
  loadFullThreadConversationCost,
  type ConversationHistory,
} from './loadFullThreadConversationCost';
import type { ThreadSessionCommands, ThreadOpenLease } from './open/threadSessionTypes';

/** Owns the cost view separately from the thread's rendered scroll window. */
export const useFullThreadConversationCost = ({
  mx,
  room,
  threadId,
  sessionId,
  scheduler,
  persist,
  viewerId,
  ignoredUserIds,
  history,
  events,
  ownEvents,
  prefixEvents,
  commands,
  enabled,
}: {
  mx: MatrixClient;
  room: Room;
  threadId: string;
  sessionId?: string;
  scheduler: BackfillScheduler;
  persist: EnginePersistFacade;
  viewerId?: string;
  ignoredUserIds: ReadonlySet<string>;
  history: ThreadSummaryHistory;
  events: MatrixEvent[];
  ownEvents: MatrixEvent[];
  prefixEvents: MatrixEvent[];
  commands: Pick<ThreadSessionCommands, 'captureLease' | 'isCurrent'>;
  enabled: boolean;
}) => {
  const thread = room.getThread(threadId);
  const liveTimeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
  const [loaded, setLoaded] = useState<{
    lease: ThreadOpenLease;
    liveTimeline?: EventTimeline;
    history: ConversationHistory;
  }>();
  const current =
    enabled && loaded && commands.isCurrent(loaded.lease) && loaded.liveTimeline === liveTimeline
      ? loaded.history
      : undefined;
  const lostPrefixAccess = current?.prefix?.events.some(
    (event) => !resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId)
  );
  const full = lostPrefixAccess ? undefined : current;
  const costEvents = useMemo(() => {
    if (!full) return events;
    let prefix = prefixEvents;
    if (!history.prefixComplete) {
      const prefixById = new Map(prefixEvents.map((event) => [event.getId(), event]));
      prefix = (full.prefix?.events ?? []).flatMap((event) => {
        const { roomId } = room;
        const id = event.getId();
        const shown = prefixById.get(id) ?? event;
        return event.isRedacted() ||
          shown.isRedacted() ||
          (id &&
            resolveHopRoom(mx, room, event.getRoomId() ?? roomId)
              ?.findEventById(id)
              ?.isRedacted())
          ? []
          : [shown];
      });
    }
    return [...prefix, ...mergeThreadHistoryEvents(full.own, ownEvents, thread?.events ?? [])];
  }, [events, full, history.prefixComplete, mx, ownEvents, prefixEvents, room, thread]);
  const getTimelineSet = useCallback(
    (event: MatrixEvent) => getCostTimelineSet(mx, room, event),
    [mx, room]
  );
  const cost = useThreadConversationCostSummary(costEvents, {
    history: full ? { sdkLoaded: true, canPaginateBack: false, hasMoreCachedBack: false } : history,
    ignoredUserIds,
    viewerId,
    getTimelineSet,
  });
  const sources = useLatestRef({
    mx,
    sessionId,
    scheduler,
    persist,
    viewerId,
    ignoredUserIds,
    liveEvents: ownEvents,
  });
  const loadFullCost = useCallback(async () => {
    const lease = commands.captureLease();
    const isCurrent = () =>
      !!lease &&
      commands.isCurrent(lease) &&
      room.getThread(threadId)?.getUnfilteredTimelineSet().getLiveTimeline() === liveTimeline;
    if (!lease || !isCurrent() || lostPrefixAccess) {
      return { cost: undefined, failed: true, unavailable: lostPrefixAccess };
    }
    const result = await loadFullThreadConversationCost({
      ...sources.current,
      room,
      threadId,
      isCurrent,
    });
    if (!result.failed && isCurrent()) setLoaded({ lease, liveTimeline, history: result.history });
    return result;
  }, [commands, liveTimeline, lostPrefixAccess, room, sources, threadId]);
  return useMemo(
    () => ({ cost, loadFullCost: enabled ? loadFullCost : undefined }),
    [cost, enabled, loadFullCost]
  );
};
