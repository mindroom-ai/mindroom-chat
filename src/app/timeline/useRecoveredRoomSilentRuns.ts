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
import { getUnplacedQuietSyncEdits } from '../matrix/client/syncedEdits';
import { isEventOrderedAfter } from '../matrix/editEvent';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import {
  isSilentRunAuditCandidate,
  isSilentRunCheckpoint,
} from '../matrix/protocol/silentScheduleRun';

const EMPTY: readonly MatrixEvent[] = [];
type Lookup = { edit: MatrixEvent; parent?: MatrixEvent };
const oldest = (lookups: Map<string, Lookup>) =>
  [...lookups].reduce((a, b) => (isEventOrderedAfter(a[1].edit, b[1].edit) ? b : a));

const isLiveLinked = (set: EventTimelineSet, id: string) => {
  const timeline = set.getTimelineForEvent(id);
  return !!timeline && set.isTimelineInLiveChain(timeline);
};

export const liveLinkedRoomEvent = (room: Room, id: string): MatrixEvent | undefined => {
  const set = room.getUnfilteredTimelineSet();
  return isLiveLinked(set, id) ? set.findEventById(id) : undefined;
};

/** Recover a missing parent from current sync or hydration. Never insert the read into history. */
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
    const recover = (id: string, edit: MatrixEvent, redaction = false) => {
      if (byId.size >= STARTUP_SYNC_TIMELINE_LIMIT) {
        const [oldestId, oldestLookup] = oldest(byId);
        if (!isEventOrderedAfter(edit, oldestLookup.edit)) return;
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
    const observe = (event: MatrixEvent, accept = recover) => {
      if (event.status || event.getRoomId() !== room.roomId) return;
      const redaction = event.isRedaction();
      const id: unknown = event.getAssociatedId() ?? event.getWireContent().redacts;
      if (!isEventId(id)) return;
      if (redaction && liveLinkedRoomEvent(room, id)?.isRedacted()) {
        // Sync retires the linked parent in place; the projection's event array may not change.
        forget(id);
        publish();
        return;
      }
      const previous = byId.get(id);
      const edit = redaction ? previous?.edit : event;
      if (!edit) return;
      if (redaction) {
        forget(id);
        publish();
      } else {
        const editId = edit.getId() ?? '';
        const timeline = set.getTimelineForEvent(editId);
        if (
          previous ||
          (timeline && timeline !== set.getLiveTimeline()) ||
          !isSilentRunAuditCandidate(edit.event) ||
          !edit.isRelation(RelationType.Replace) ||
          edit.isRedacted() ||
          isKnownRedactedEventId(room, editId) ||
          isLiveLinked(set, id)
        )
          return;
      }
      if (eligibility.current(edit.getSender() ?? '')) accept(id, edit, redaction);
    };
    const onEvent = (event: MatrixEvent) => observe(event);
    rescan.current = () => {
      const limit = STARTUP_SYNC_TIMELINE_LIMIT - byId.size;
      if (!limit) return;
      const candidates = new Map<string, Lookup>();
      const collect = (id: string, edit: MatrixEvent) => {
        const previous = candidates.get(id);
        if (previous && !isEventOrderedAfter(edit, previous.edit)) return;
        if (!previous && candidates.size >= limit) {
          const [oldestId, oldestLookup] = oldest(candidates);
          if (!isEventOrderedAfter(edit, oldestLookup.edit)) return;
          candidates.delete(oldestId);
        }
        candidates.set(id, { edit });
      };
      const events = set.getLiveTimeline().getEvents();
      for (let i = events.length - 1; i >= 0 && candidates.size < limit; i -= 1) {
        const edit = events[i]!;
        if (edit.isRelation(RelationType.Replace) && !edit.isRedaction()) observe(edit, collect);
      }
      for (const edit of getUnplacedQuietSyncEdits(room)) observe(edit, collect);
      for (const [id, { edit }] of [...candidates].sort((a, b) =>
        isEventOrderedAfter(a[1].edit, b[1].edit) ? -1 : 1
      ))
        recover(id, edit);
    };
    mx.on(ClientEvent.Event, onEvent);
    room.on(RoomEvent.TimelineReset, onReset);
    return () => {
      controller.abort();
      clear();
      rescan.current = undefined;
      mx.off(ClientEvent.Event, onEvent);
      room.off(RoomEvent.TimelineReset, onReset);
    };
  }, [eligibility, room]);
  useEffect(() => rescan.current?.(), [canShow, room]);
  return snapshot?.timeline === room?.getLiveTimeline() ? (snapshot?.events ?? EMPTY) : EMPTY;
}
