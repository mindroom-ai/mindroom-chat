import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type EventTimeline,
  type EventTimelineSet,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { fetchDetachedRoomEvent } from '../event-store/cache/useRoomEvent';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isEventId } from '../lib/matrixIds';
import { STARTUP_SYNC_TIMELINE_LIMIT } from '../matrix/client/clientSyncPolicy';
import { isEventOrderedAfter } from '../matrix/editEvent';
import {
  isSilentRunAuditCandidate,
  isSilentRunCheckpoint,
} from '../matrix/protocol/silentScheduleRun';

const EMPTY: readonly MatrixEvent[] = [];
type Lookup = { edit: MatrixEvent; parent?: MatrixEvent };

const isLiveLinked = (set: EventTimelineSet, id: string) => {
  const timeline = set.getTimelineForEvent(id);
  return !!timeline && set.isTimelineInLiveChain(timeline);
};

export const liveLinkedRoomEvent = (room: Room, id: string): MatrixEvent | undefined => {
  const set = room.getUnfilteredTimelineSet();
  return isLiveLinked(set, id) ? set.findEventById(id) : undefined;
};

/** The raw live segment can have a checkpoint but not the parent. Never insert the read into history. */
export function useRecoveredRoomSilentRuns(
  room: Room | undefined,
  canShow: (sender: string) => boolean
) {
  const eligibility = useLatestRef(canShow);
  const rescan = useRef<() => void>(undefined);
  const [snapshot, setSnapshot] = useState<{ timeline: EventTimeline; events: MatrixEvent[] }>();
  useLayoutEffect(() => {
    if (!room) return;
    const mx = room.client;
    const set = room.getUnfilteredTimelineSet();
    const byId = new Map<string, Lookup>();
    const controller = new AbortController();
    const publish = () =>
      setSnapshot({
        timeline: set.getLiveTimeline(),
        events: [...byId.values()].flatMap(({ parent }) => (parent ? [parent] : [])),
      });
    const forget = (id: string) => {
      byId.get(id)?.parent?.off(MatrixEventEvent.Decrypted, publish);
      byId.delete(id);
    };
    const observe = (event: MatrixEvent) => {
      if (event.status || event.getRoomId() !== room.roomId) return;
      const redaction = event.isRedaction();
      const id: unknown = event.getAssociatedId() ?? event.getWireContent().redacts;
      if (!isEventId(id)) return;
      const previous = byId.get(id);
      const edit = redaction ? previous?.edit : event;
      if (
        !edit ||
        (!redaction &&
          (!isSilentRunAuditCandidate(edit.event) || !edit.isRelation(RelationType.Replace)))
      )
        return;
      if (redaction) {
        forget(id);
        publish();
      } else if (
        previous ||
        set.getTimelineForEvent(edit.getId() ?? '') !== set.getLiveTimeline() ||
        isLiveLinked(set, id)
      )
        return;
      if (!eligibility.current(edit.getSender() ?? '')) return;
      if (byId.size >= STARTUP_SYNC_TIMELINE_LIMIT) {
        const [oldestId, oldest] = [...byId].reduce((a, b) =>
          isEventOrderedAfter(a[1].edit, b[1].edit) ? b : a
        );
        if (!isEventOrderedAfter(edit, oldest.edit)) return;
        forget(oldestId);
        publish();
      }
      const lookup: Lookup = { edit };
      byId.set(id, lookup);
      // The server adjudicates an off-timeline redaction. Reuse neither the SDK's copy nor its edits.
      void fetchDetachedRoomEvent(mx, room.roomId, id, controller.signal).then(
        (parent) => {
          if (
            byId.get(id) !== lookup ||
            parent.isRedacted() ||
            (redaction
              ? parent.getSender() !== edit.getSender() ||
                parent.getWireType() !== edit.getWireType()
              : !isSilentRunCheckpoint(parent, edit))
          )
            return;
          lookup.parent = parent;
          parent.on(MatrixEventEvent.Decrypted, publish);
          void mx.decryptEventIfNeeded(parent).catch(() => undefined);
          publish();
        },
        () => {
          if (byId.get(id) === lookup) forget(id);
        }
      );
    };
    const clear = () => {
      for (const id of byId.keys()) forget(id);
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== set) return;
      clear();
      publish();
    };
    publish();
    rescan.current = () => {
      const events = set.getLiveTimeline().getEvents();
      // Bound detached reads, not the raw events already in memory.
      for (let i = events.length - 1; i >= 0 && byId.size < STARTUP_SYNC_TIMELINE_LIMIT; i -= 1) {
        const edit = events[i]!;
        if (edit.isRelation(RelationType.Replace) && !edit.isRedaction()) observe(edit);
      }
    };
    mx.on(ClientEvent.Event, observe);
    room.on(RoomEvent.TimelineReset, onReset);
    return () => {
      controller.abort();
      clear();
      rescan.current = undefined;
      mx.off(ClientEvent.Event, observe);
      room.off(RoomEvent.TimelineReset, onReset);
    };
  }, [eligibility, room]);
  useEffect(() => rescan.current?.(), [canShow, room]);
  return snapshot?.timeline === room?.getLiveTimeline() ? (snapshot?.events ?? EMPTY) : EMPTY;
}
