import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { summarizeThreadConversationCost } from '../event-store/threads/threadConversationCost';
import { ownThreadId } from '../event-store/threads/threadFork';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import { createEditRelationsView } from './fork/editRelationsView';
import { loadThreadForkPrefix } from './fork/loadThreadForkPrefix';
import {
  loadThreadHistory,
  mergeThreadHistoryEvents,
  resolveHopRoom,
  type ThreadHistorySources,
} from './fork/loadThreadHistory';

type HistoryArgs = Omit<ThreadHistorySources, 'drainToStart'> & {
  threadId: string;
  liveEvents?: MatrixEvent[];
};
type Viewer = { viewerId?: string; ignoredUserIds: ReadonlySet<string> };

export const createCostTimelineSetReader = (mx: MatrixClient, room: Room, edits: MatrixEvent[]) => {
  const withEdits = createEditRelationsView(edits);
  return (event: MatrixEvent) => {
    const eventRoom = resolveHopRoom(mx, room, event.getRoomId() ?? room.roomId);
    return withEdits(
      eventRoom?.getThread(ownThreadId(event) ?? event.getId() ?? '')?.timelineSet ??
        eventRoom?.getUnfilteredTimelineSet?.()
    );
  };
};

/** Read the whole conversation, or just what is cached when no scheduler is provided. */
export const readThreadConversationHistory = async ({
  threadId,
  liveEvents,
  ...sources
}: HistoryArgs) => {
  const { mx, room, isCurrent } = sources;
  const historySources = { ...sources, drainToStart: true };
  const own = await loadThreadHistory(historySources, threadId, { liveEvents });
  const root = own.events.find((event) => event.getId() === threadId);
  const prefix =
    root && isCurrent()
      ? await loadThreadForkPrefix(
          {
            roomId: room.roomId,
            loadThreadEvents: async (roomId, id, forkPointId) => {
              const parent = resolveHopRoom(mx, room, roomId);
              if (!parent) return { events: [], complete: false, unavailable: true };
              return loadThreadHistory(
                {
                  ...historySources,
                  room: parent,
                  isCurrent: () => isCurrent() && resolveHopRoom(mx, room, roomId) === parent,
                },
                id,
                { forkPointId }
              );
            },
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
      history: {
        sdkLoaded: sameWindow && own.complete,
        canPaginateBack: false,
        hasMoreCachedBack: false,
        prefixComplete: prefix?.complete === true,
      },
      ignoredUserIds,
      isTrustedSender: (sender) => isMindroomAgentUserIdForViewer(sender, viewerId),
      getTimelineSet: createCostTimelineSetReader(mx, room, [
        ...(own.edits ?? []),
        ...(prefix?.edits ?? []),
      ]),
    }
  );

export const loadFullThreadConversationCost = async (args: HistoryArgs & Viewer) => {
  const history = await readThreadConversationHistory(args);
  return {
    history,
    cost: args.isCurrent() ? summarizeConversationHistory(args, history) : undefined,
    failed: !history.own.complete || history.prefix?.complete !== true,
    unavailable: history.own.unavailable || history.prefix?.unavailable,
  };
};
