import {
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { hydrateLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { findThreadRoom } from '../../event-store/threads/threadRouteUtils';
import {
  getThreadRootCandidate,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { isRecord } from '../../lib/isRecord';
import { isThreadNotFoundError } from './threadBootstrap';
import type { ThreadTargetCommands } from './threadSessionTypes';

type TargetContext = {
  isCurrentThreadOpen: () => boolean;
  mx: MatrixClient;
  room: Room;
  threadId: string;
};

export const isThreadTargetInSdk = (thread: Thread | null, eventId: string): boolean =>
  !!thread && getThreadTimelineEvents(thread).some((event) => event.getId() === eventId);

/** A detached permalink target is renderable but is not part of the read timeline. */
export const excludeDetachedThreadTarget = (events: MatrixEvent[], detachedTargetId?: string) =>
  detachedTargetId ? events.filter((event) => event.getId() !== detachedTargetId) : events;

/** Verify the reply independently of the root. This proves nothing about thread history. */
const fetchMissingRootTarget = async ({
  eventId,
  isCurrentThreadOpen,
  mx,
  room,
  threadId,
}: TargetContext & { eventId: string }) => {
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

export const createThreadOpenTargetSession = ({
  eventId,
  isForkDraft,
  notifyEventsChanged,
  onThreadLoadError,
  showDetachedTarget,
  targets,
  ...context
}: TargetContext & {
  eventId?: string;
  isForkDraft?: boolean;
  notifyEventsChanged: () => void;
  onThreadLoadError?: (threadId: string) => void;
  showDetachedTarget: (event: MatrixEvent) => void;
  targets: ThreadTargetCommands;
}) => {
  const { isCurrentThreadOpen, mx, room, threadId } = context;
  const targetId = eventId === threadId ? undefined : eventId;
  const queue = (id: string) => targets.queue({ threadId, eventId: id, highlight: true });
  let releaseKnownTarget: (() => void) | undefined;

  const showVerifiedTarget = async (id: string) => {
    const canShow = () => {
      if (!isCurrentThreadOpen() || isForkDraft || getThreadRootCandidate(room, threadId))
        return false;
      if (isThreadTargetInSdk(room.getThread(threadId), id)) return false;
      const owner = findThreadRoom(mx.getRooms(), threadId);
      return !owner || owner.roomId === room.roomId;
    };
    if (!canShow()) return false;
    const target = await fetchMissingRootTarget({ ...context, eventId: id });
    if (!target || !canShow()) return false;

    // Let sync redact this reply without putting it on a timeline or creating a thread.
    const wasKnown = room.getKnownEvent(id);
    const reply = room.addKnownEvent(target);
    if (!wasKnown && room.getKnownEvent(id) === reply) {
      releaseKnownTarget = () => {
        if (room.getKnownEvent(id) === reply) room.forgetKnownEvent(id);
      };
    }
    if (reply.isRedacted()) return false;
    showDetachedTarget(reply);
    return true;
  };

  return {
    onThreadNotFound: async (hasThreadModel: boolean) => {
      const shown = targetId && (await showVerifiedTarget(targetId));
      if (!isCurrentThreadOpen()) return;
      if (shown) queue(targetId);
      else if (!hasThreadModel) onThreadLoadError?.(threadId);
    },
    load: async () => {
      if (!targetId) return;
      const timelineSet = room.getThread(threadId)?.getUnfilteredTimelineSet();
      if (timelineSet) {
        const [error] = await to(mx.getEventTimeline(timelineSet, targetId));
        if (!isCurrentThreadOpen()) return;
        if (!error) notifyEventsChanged();
        else if (isThreadNotFoundError(error)) await showVerifiedTarget(targetId);
      }
      if (isCurrentThreadOpen()) queue(targetId);
    },
    cleanup: () => releaseKnownTarget?.(),
  };
};
