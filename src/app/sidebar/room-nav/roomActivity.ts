import { useEffect, useRef } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type MatrixEventHandlerMap,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { subscribeThreadListGapRepair } from '../../matrix/client/threadListGaps';
import { peekRetainedThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isHiddenReferenceEvent, reactionOrEditEvent } from '../../matrix/room';
import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import type { RoomSortMode } from './roomOrder';

export type SubRoomChildrenTree = { children: ReadonlyMap<string, string[]> };

const validTs = (ts: unknown): number =>
  typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : 0;

/** Whether `event` is a real, unredacted message event that counts toward room activity. */
const isActivityMessageEvent = (event: MatrixEvent | null | undefined, room: Room): boolean => {
  if (!event) return false;
  if (event.getStateKey?.() !== undefined) return false;
  const type = event.getType?.();
  if (!type || !getTimelineMessageKind(type) || isSilentScheduledEvent(event, room)) return false;
  if (event.isRedacted?.()) return false;
  if (reactionOrEditEvent(event)) return false;
  if (isHiddenReferenceEvent(event)) return false;
  if (type === 'm.room.message' && isThreadSummaryEvent(event)) return false;
  return true;
};

const latestActivityMessageTs = (
  events: readonly MatrixEvent[] | undefined,
  room: Room
): number => {
  if (!events) return 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || !isActivityMessageEvent(event, room)) continue;
    const ts = validTs(event.getTs?.());
    if (ts > 0) return ts;
  }
  return 0;
};

/**
 * Latest message activity timestamp for `room`, combining the live main timeline and all known
 * threads (loaded thread timelines plus bundled `replyToEvent` summaries) while counting only
 * real, unredacted message events (ignoring state events, reactions, `m.replace` edits,
 * redactions, and hidden references). Falls back to `room.getLastActiveTimestamp()` only when no
 * live-timeline events are loaded yet.
 */
export const getRoomActivityTimestamp = (room: Room | null | undefined): number => {
  if (!room) return 0;
  const mainEvents = room.getLiveTimeline?.()?.getEvents?.();
  let maxTs = latestActivityMessageTs(mainEvents, room);

  const threads = room.getThreads?.();
  if (threads) {
    for (const thread of threads) {
      maxTs = Math.max(maxTs, latestActivityMessageTs(thread.events ?? thread.timeline, room));
      const reply = thread.replyToEvent;
      if (reply && isActivityMessageEvent(reply, room)) {
        maxTs = Math.max(maxTs, validTs(reply.getTs?.()));
      } else if (reply && isThreadSummaryEvent(reply)) {
        // A title can displace a conversational reply the SDK never put on a timeline.
        const retained = peekRetainedThreadSummaryReply(thread);
        const retainedId = retained?.getId();
        for (const previous of [
          retainedId && isKnownRedactedEventId(room, retainedId) ? undefined : retained,
          getBundledThreadPreviews(room, thread.rootEvent).reply,
        ]) {
          if (previous && isActivityMessageEvent(previous, room))
            maxTs = Math.max(maxTs, validTs(previous.getTs()));
        }
      }
    }
  }

  // Only fall back when the room has no loaded main-timeline events; if events are loaded (e.g.
  // only state events or `m.replace` edits), never fall back because `getLastActiveTimestamp()`
  // counts non-message events.
  if (maxTs === 0 && (!mainEvents || mainEvents.length === 0)) {
    return validTs(room.getLastActiveTimestamp?.());
  }
  return maxTs;
};

/** Max activity timestamp of `roomId` and all nested descendant sub-rooms in `tree`. */
export const getSubRoomTreeActivityTs = (
  client: MatrixClient,
  roomId: string,
  tree?: SubRoomChildrenTree
): number => {
  let maxTs = getRoomActivityTimestamp(client.getRoom(roomId));
  const stack = [...(tree?.children.get(roomId) ?? [])];
  const seen = new Set<string>([roomId]);
  while (stack.length > 0) {
    const childId = stack.pop();
    if (!childId || seen.has(childId)) continue;
    seen.add(childId);
    maxTs = Math.max(maxTs, getRoomActivityTimestamp(client.getRoom(childId)));
    const nested = tree?.children.get(childId);
    if (nested) stack.push(...nested);
  }
  return maxTs;
};

/** Sorts `roomIds` descending by effective activity timestamp; ties preserve input (A to Z) order. */
export const sortRoomIdsByActivity = (
  client: MatrixClient,
  roomIds: readonly string[],
  tree?: SubRoomChildrenTree
): string[] => {
  if (roomIds.length <= 1) return [...roomIds];
  const ts = new Map(roomIds.map((id) => [id, getSubRoomTreeActivityTs(client, id, tree)]));
  return [...roomIds].sort((a, b) => (ts.get(b) ?? 0) - (ts.get(a) ?? 0));
};

/** Applies the section's active sort mode (`recent`, `manual`, or `name`) to A-to-Z top room IDs. */
export const orderRoomsForMode = (
  client: MatrixClient,
  mode: RoomSortMode,
  topRoomIds: readonly string[],
  savedOrder: (roomIds: readonly string[]) => string[],
  tree?: SubRoomChildrenTree
): string[] => {
  if (mode === 'recent') return sortRoomIdsByActivity(client, topRoomIds, tree);
  return mode === 'manual' ? savedOrder(topRoomIds) : [...topRoomIds];
};

const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

export type ActivityTrackedSection = {
  recent: boolean;
  showTimes: boolean;
  baseTop: readonly string[];
  orderedTop: readonly string[];
  tree: SubRoomChildrenTree;
  trackedRoomIds: ReadonlySet<string>;
};

/**
 * Subscribes to live timeline events (both main timeline and thread replies, which `matrix-js-sdk`
 * re-emits on the client as `RoomEvent.Timeline`), `RoomEvent.Redaction` (covering both remote
 * redactions and local-echo delete confirmations), `MatrixEventEvent.Decrypted`, and agent trust
 * changes while at least one tracked section uses Recent sorting or shows activity times. Also
 * refreshes after gap repair, which can recover replies without delivering a live event.
 * Batches backward pages and cached tail appends on the live room timeline. Ignores other history.
 */
export const useRoomActivityListener = (
  sections: readonly ActivityTrackedSection[],
  onChange: () => void
): void => {
  const client = useMatrixClient();
  const enabled = sections.some((section) => section.recent || section.showTimes);
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!enabled) return undefined;
    const isTrackedRoom = (roomId: string): boolean =>
      sectionsRef.current.some(
        (section) => (section.recent || section.showTimes) && section.trackedRoomIds.has(roomId)
      );

    const refreshTrackedSections = (roomId?: string): void => {
      for (const section of sectionsRef.current) {
        if (!section.recent && !section.showTimes) continue;
        if (
          roomId === undefined ? !section.trackedRoomIds.size : !section.trackedRoomIds.has(roomId)
        ) {
          continue;
        }
        if (
          section.showTimes ||
          !sameOrder(
            section.orderedTop,
            sortRoomIdsByActivity(client, section.baseTop, section.tree)
          )
        ) {
          onChangeRef.current();
          return;
        }
      }
    };

    const pendingHistory = new Map<string, number>();
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      removed,
      data
    ) => {
      if (!room) return;
      const live = !toStartOfTimeline && data.liveEvent;
      if (!live && (removed || !data.timeline || data.timeline !== room.getLiveTimeline())) return;
      if (!isActivityMessageEvent(event, room)) return;
      const { roomId } = room;
      if (live) {
        refreshTrackedSections(roomId);
        return;
      }
      if (!isTrackedRoom(roomId)) return;
      const previous = pendingHistory.get(roomId);
      pendingHistory.set(roomId, Math.max(previous ?? 0, validTs(event.getTs())));
      if (previous !== undefined) return;
      queueMicrotask(() => {
        const latest = pendingHistory.get(roomId);
        pendingHistory.delete(roomId);
        if (latest && latest >= getRoomActivityTimestamp(room)) refreshTrackedSections(roomId);
      });
    };

    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (_event, room) => {
      if (room) refreshTrackedSections(room.roomId);
    };

    const onDecrypted: MatrixEventHandlerMap[MatrixEventEvent.Decrypted] = (event) => {
      const roomId = event?.getRoomId?.();
      if (!roomId || !isTrackedRoom(roomId)) return;
      const room = client.getRoom(roomId);
      if (!room || isSilentScheduledEvent(event, room)) return;
      const eventTs = validTs(event.getTs?.());
      if (eventTs > 0 && eventTs < getRoomActivityTimestamp(room)) return;
      refreshTrackedSections(roomId);
    };

    client.on(RoomEvent.Timeline, onTimeline);
    client.on(RoomEvent.Redaction, onRedaction);
    client.on(MatrixEventEvent.Decrypted, onDecrypted);
    const stopTrust = subscribeAgentTrust(refreshTrackedSections, client);
    const stopGapRepair = subscribeThreadListGapRepair(client, refreshTrackedSections);
    return () => {
      pendingHistory.clear();
      stopTrust();
      stopGapRepair();
      client.off(RoomEvent.Timeline, onTimeline);
      client.off(RoomEvent.Redaction, onRedaction);
      client.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [client, enabled]);
};
