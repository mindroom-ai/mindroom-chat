import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { summarizeThreadConversationCost } from '../event-store/threads/threadConversationCost';
import { ownThreadId } from '../event-store/threads/threadFork';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { createEditRelationsView } from './fork/editRelationsView';
import { loadThreadForkPrefix, type ThreadForkPrefix } from './fork/loadThreadForkPrefix';
import {
  loadForkHopHistory,
  loadThreadHistory,
  mergeThreadHistoryEvents,
  resolveHopRoom,
  type ThreadHistory,
  type ThreadHistorySources,
} from './fork/loadThreadHistory';

type HistoryArgs = Omit<ThreadHistorySources, 'drainToStart'> & {
  threadId: string;
  liveEvents?: MatrixEvent[];
};
type Viewer = { viewerId?: string; ignoredUserIds: ReadonlySet<string> };

export const createCostTimelineSetReader = (
  mx: MatrixClient,
  room: Room,
  own?: ThreadHistory,
  prefix?: Pick<ThreadForkPrefix, 'edits' | 'serverHeads'>
) => {
  const withEdits = createEditRelationsView([...(own?.edits ?? []), ...(prefix?.edits ?? [])]);
  const ownIds = new Set(own?.events.map((event) => event.getId()));
  return (event: MatrixEvent) => {
    const eventRoom = resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId);
    const id = event.getId() ?? '';
    return withEdits(
      eventRoom?.getThread(ownThreadId(event) ?? id)?.timelineSet ??
        eventRoom?.getUnfilteredTimelineSet?.(),
      ownIds.has(id) ? own?.serverHead : prefix?.serverHeads?.get(id)
    );
  };
};

/** Read the whole conversation, or just what is cached when no scheduler is provided. */
export const readThreadConversationHistory = async ({
  threadId,
  liveEvents,
  ...sources
}: HistoryArgs) => {
  const { room, isCurrent } = sources;
  const historySources = { ...sources, drainToStart: true };
  const own = await loadThreadHistory(historySources, threadId, { liveEvents });
  const root = own.events.find((event) => event.getId() === threadId);
  const prefix =
    root && isCurrent()
      ? await loadThreadForkPrefix(
          {
            roomId: room.roomId,
            loadThreadEvents: (roomId, id, forkPointId) =>
              loadForkHopHistory(historySources, roomId, id, forkPointId),
          },
          root
        )
      : undefined;
  return { own, prefix };
};

export type ConversationHistory = Awaited<ReturnType<typeof readThreadConversationHistory>>;

export const summarizeConversationHistory = (
  { mx, room, viewerId, ignoredUserIds }: Pick<HistoryArgs, 'mx' | 'room'> & Viewer,
  { own, prefix }: ConversationHistory,
  sdkLive: MatrixEvent[] = [],
  sameWindow = true
) =>
  summarizeThreadConversationCost(
    [...(prefix?.events ?? []), ...mergeThreadHistoryEvents(own, [], sdkLive)],
    {
      historyComplete: sameWindow && own.complete && prefix?.complete === true,
      ignoredUserIds,
      isTrustedSender: (sender) => isMindroomAgentUserIdForViewer(sender, viewerId),
      getTimelineSet: createCostTimelineSetReader(mx, room, own, prefix),
    }
  );
