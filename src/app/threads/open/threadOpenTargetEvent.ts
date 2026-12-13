import { RelationType, type MatrixClient, type Room } from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import { isRecord } from '../../lib/isRecord';
import type { ThreadTargetCommands } from './threadSessionTypes';

type RunThreadOpenTargetEventOptions = {
  eventId?: string;
  notifyEventsChanged: () => void;
  isCurrentThreadOpen: () => boolean;
  mx: MatrixClient;
  room: Room;
  targets: ThreadTargetCommands;
  shouldScrollToLatestOnOpen: boolean;
  threadId: string;
};

export const runThreadOpenTargetEvent = async ({
  eventId,
  notifyEventsChanged,
  isCurrentThreadOpen,
  mx,
  room,
  targets,
  shouldScrollToLatestOnOpen,
  threadId,
}: RunThreadOpenTargetEventOptions): Promise<boolean> => {
  if (shouldScrollToLatestOnOpen || !eventId || eventId === threadId) {
    return true;
  }

  const evtThreadTimelineSet = room.getThread(threadId)?.getUnfilteredTimelineSet();
  if (evtThreadTimelineSet) {
    const [evtErr] = await to(mx.getEventTimeline(evtThreadTimelineSet, eventId));
    if (!isCurrentThreadOpen()) return false;
    if (!evtErr) {
      notifyEventsChanged();
    }
  }

  targets.queue({
    threadId,
    eventId,
    highlight: true,
    onScroll: undefined,
  });
  return true;
};

/** Verify the reply independently of the root. This proves nothing about thread history. */
export const fetchMissingRootTarget = async ({
  eventId,
  isCurrentThreadOpen,
  mx,
  room,
  threadId,
}: Pick<RunThreadOpenTargetEventOptions, 'isCurrentThreadOpen' | 'mx' | 'room' | 'threadId'> & {
  eventId: string;
}) => {
  const [error, raw] = await to(mx.fetchRoomEvent(room.roomId, eventId));
  if (error || !isCurrentThreadOpen() || raw?.event_id !== eventId || raw.room_id !== room.roomId) {
    return undefined;
  }
  // Check the server's copy before the SDK mapper can reuse a local copy.
  const relation: unknown = raw.content?.['m.relates_to'];
  if (
    raw.state_key !== undefined ||
    raw.unsigned?.redacted_because ||
    !isRecord(relation) ||
    relation.rel_type !== RelationType.Thread ||
    relation.event_id !== threadId
  ) {
    return undefined;
  }
  const [hydrateError, event] = await to(hydrateLoadedEvent(mx, raw));
  if (hydrateError || event.threadRootId !== threadId || !isVisibleThreadReplyEvent(event, room)) {
    return undefined;
  }
  const sender = event.getSender();
  return sender && mx.isUserIgnored(sender) ? undefined : event;
};
