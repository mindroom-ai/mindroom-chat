import { useEffect, useRef, useState } from 'react';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isEventId } from '../lib/matrixIds';
import { STARTUP_SYNC_TIMELINE_LIMIT } from '../matrix/client/clientSyncPolicy';
import {
  isSilentRunAuditCandidate,
  isSilentRunCheckpoint,
} from '../matrix/protocol/silentScheduleRun';

const EMPTY: MatrixEvent[] = [];
type Lookup = { edit: MatrixEvent; parent?: MatrixEvent };

/** A limited room sync can contain newer checkpoints but not the provisional parent. */
export function useRecoveredRoomSilentRuns(
  room: Room | undefined,
  canShow: (sender: string) => boolean
): readonly MatrixEvent[] {
  const [snapshot, setSnapshot] = useState<{ room: Room; events: MatrixEvent[] }>();
  const canShowRef = useLatestRef(canShow);
  const rescan = useRef<() => void>(undefined);
  useEffect(() => {
    const mx = room?.client;
    if (!room || typeof mx?.fetchRoomEvent !== 'function') return undefined;
    const roomTimelineSet = room.getUnfilteredTimelineSet();
    const isInLiveChain = (id: string) => {
      // A limited sync can leave the old segment indexed but outside the current room history.
      const timeline = roomTimelineSet.getTimelineForEvent(id);
      return !!timeline && roomTimelineSet.isTimelineInLiveChain(timeline);
    };
    let controller = new AbortController();
    const lookups = new Map<string, Lookup>();
    const publish = () => {
      const events = [...lookups.values()].flatMap(({ edit, parent }) =>
        parent && isSilentRunCheckpoint(parent, edit) ? [parent] : []
      );
      setSnapshot((previous) =>
        events.length || previous?.events.length ? { room, events } : undefined
      );
    };
    const load = (id: string, edit: MatrixEvent) => {
      const previous = lookups.get(id);
      previous?.parent?.off(MatrixEventEvent.Decrypted, publish);
      const lookup: Lookup = { edit };
      lookups.set(id, lookup);
      const { signal } = controller;
      void mx.fetchRoomEvent(room.roomId, id, { abortSignal: signal }).then(
        (raw) => {
          if (signal.aborted || lookups.get(id) !== lookup) return;
          if (
            raw.event_id === id &&
            (raw.room_id === undefined || raw.room_id === room.roomId) &&
            raw.sender === edit.getSender() &&
            isSilentRunAuditCandidate(raw)
          ) {
            const parent = new MatrixEvent({ ...raw, room_id: room.roomId });
            if (!parent.isRedacted()) {
              lookup.parent = parent;
              parent.on(MatrixEventEvent.Decrypted, publish);
              void mx.decryptEventIfNeeded(parent).catch(() => undefined);
            }
          }
          publish();
        },
        () => {
          if (signal.aborted || lookups.get(id) !== lookup) return;
          lookups.delete(id);
          publish();
        }
      );
    };
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId || event.status || event.isRedacted()) return;
      const id: unknown = event.getAssociatedId() ?? event.getWireContent().redacts;
      if (!isEventId(id)) return;
      if (event.isRedaction()) {
        // The server can adjudicate a redaction of an off-timeline parent; don't tombstone it
        // based on a redaction whose authority the room couldn't check locally.
        const lookup = lookups.get(id);
        if (lookup) load(id, lookup.edit);
      } else if (
        !lookups.has(id) &&
        event.isRelation(RelationType.Replace) &&
        isSilentRunAuditCandidate(event.event) &&
        !isInLiveChain(id) &&
        canShowRef.current(event.getSender() ?? '')
      ) {
        load(id, event);
      }
    };
    const scan = () =>
      room.getLiveTimeline().getEvents().slice(-STARTUP_SYNC_TIMELINE_LIMIT).forEach(onEvent);
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== SyncState.Syncing) scan();
    };
    const clear = () => {
      controller.abort();
      lookups.forEach(({ parent }) => parent?.off(MatrixEventEvent.Decrypted, publish));
      lookups.clear();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== roomTimelineSet) return;
      clear();
      controller = new AbortController();
      publish();
      scan();
    };
    mx.on(ClientEvent.Event, onEvent);
    mx.on(ClientEvent.Sync, onSync);
    room.on(RoomEvent.TimelineReset, onReset);
    publish();
    rescan.current = scan;
    return () => {
      rescan.current = undefined;
      clear();
      mx.off(ClientEvent.Event, onEvent);
      mx.off(ClientEvent.Sync, onSync);
      room.off(RoomEvent.TimelineReset, onReset);
    };
  }, [canShowRef, room]);
  // A new lease or late trust can make a checkpoint eligible without replacing loaded parents.
  useEffect(() => rescan.current?.(), [canShow, room]);
  return room && snapshot?.room === room ? snapshot.events : EMPTY;
}
