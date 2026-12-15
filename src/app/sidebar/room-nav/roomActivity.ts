import { useEffect, useRef } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type MatrixEventHandlerMap,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import {
  getRoomActivityTimestamp,
  isActivityMessageEvent,
} from '../../event-store/timeline/roomActivity';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import type { RoomSortMode } from './roomOrder';

export type SubRoomChildrenTree = { children: ReadonlyMap<string, string[]> };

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
  tree?: SubRoomChildrenTree;
  trackedRoomIds: ReadonlySet<string>;
};

/**
 * Subscribes to live timeline events (both main timeline and thread replies, which `matrix-js-sdk`
 * re-emits on the client as `RoomEvent.Timeline`), `RoomEvent.Redaction` (covering both remote
 * redactions and local-echo delete confirmations), `MatrixEventEvent.Decrypted`, and agent trust
 * changes while at least one tracked section uses Recent sorting or shows activity times. Ignores
 * backfill and non-message events (state events, reactions, `m.replace` edits, hidden references).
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

    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      _removed,
      data
    ) => {
      if (!room || toStartOfTimeline || !data.liveEvent) return;
      if (!isActivityMessageEvent(event, room)) return;
      refreshTrackedSections(room.roomId);
    };

    const onRedaction: RoomEventHandlerMap[RoomEvent.Redaction] = (_event, room) => {
      if (room) refreshTrackedSections(room.roomId);
    };

    const onDecrypted: MatrixEventHandlerMap[MatrixEventEvent.Decrypted] = (event) => {
      const roomId = event?.getRoomId?.();
      if (!roomId || !isTrackedRoom(roomId)) return;
      const room = client.getRoom(roomId);
      if (!room || isSilentScheduledEvent(event, room)) return;
      const eventTs = event.getTs?.() ?? 0;
      if (eventTs > 0 && eventTs < getRoomActivityTimestamp(room)) return;
      refreshTrackedSections(roomId);
    };

    client.on(RoomEvent.Timeline, onTimeline);
    client.on(RoomEvent.Redaction, onRedaction);
    client.on(MatrixEventEvent.Decrypted, onDecrypted);
    const stopTrust = subscribeAgentTrust(refreshTrackedSections, client);
    return () => {
      stopTrust();
      client.off(RoomEvent.Timeline, onTimeline);
      client.off(RoomEvent.Redaction, onRedaction);
      client.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [client, enabled]);
};
