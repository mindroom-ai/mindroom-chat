import { useEffect, useReducer, useRef } from 'react';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { fetchThreadRelationPage } from '../event-store/engine/threadRelationsFetcher';
import { getSyncedReplyPhase } from '../matrix/client/syncedEdits';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { readReplyPhase } from '../matrix/protocol/aiRun';
import { isSilentRunCheckpoint } from '../matrix/protocol/silentScheduleRun';
import { getLatestEdit, getReleasableEdits, resolveMessageEdits } from '../matrix/room';
import { getLiveReplyStore } from '../messages/live/liveReplyStore';

const isUsableCheckpoint = (room: Room, parent: MatrixEvent, edit: MatrixEvent) => {
  const id = edit.getId();
  return !!id && !isKnownRedactedEventId(room, id) && isSilentRunCheckpoint(parent, edit);
};

/** Only mounted, leased live parents need replacement history. Audits are immutable. */
export function useSilentRunCheckpoint(room: Room, parent: MatrixEvent, id: string) {
  const mx = room.client;
  const checkpoints = useRef<MatrixEvent[]>([]);
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let controller: AbortController | undefined;
    const map = mx.getEventMapper({ decrypt: false });
    const update = () => {
      // While fetching, leave the array append-only so the response can keep concurrent arrivals.
      if (!controller) {
        const usable = [...new Set(checkpoints.current)].filter((edit) =>
          isUsableCheckpoint(room, parent, edit)
        );
        const released = new Set(getReleasableEdits(usable));
        checkpoints.current = usable.filter((edit) => !released.has(edit));
      }
      refresh();
    };
    const load = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const receivedBeforeRequest = checkpoints.current.length;
      // Backward: the newest checkpoints are first. A type filter would miss encrypted edits.
      void fetchThreadRelationPage(mx, room.roomId, id, RelationType.Replace, { signal }).then(
        ({ chunk }) => {
          if (signal.aborted) return;
          const page = chunk
            .map((raw) => map({ ...raw, room_id: raw.room_id ?? room.roomId }))
            .filter((edit) => isSilentRunCheckpoint(parent, edit));
          // Replace old copies with current history, keeping sync arrivals during the request.
          checkpoints.current = [...checkpoints.current.slice(receivedBeforeRequest), ...page];
          controller = undefined;
          update();
          for (const edit of page) void mx.decryptEventIfNeeded(edit).catch(() => undefined);
        },
        () => {
          if (signal.aborted) return;
          controller = undefined;
          update();
        }
      );
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== SyncState.Syncing) load();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      // Redactions may have fallen in the gap. Drop all pre-gap copies, synced or fetched, and
      // never rehydrate them from the SDK's bundled/applied edits or the shared sync cache.
      checkpoints.current = [];
      getLiveReplyStore(mx).drop(room.roomId, id);
      refresh();
      load();
    };
    const onDecrypted = (edit: MatrixEvent) => {
      if (checkpoints.current.includes(edit)) update();
    };
    const onRedaction = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId || !event.isRedaction()) return;
      const redacts: unknown = event.event.redacts ?? event.getWireContent().redacts;
      if (redacts === id || typeof redacts !== 'string') return;
      // The server can adjudicate redactions of checkpoints that the SDK only knows by ID.
      if (checkpoints.current.some((edit) => edit.getId() === redacts)) {
        load();
        refresh();
      }
    };
    const onEvent = (event: MatrixEvent) => {
      if (event.isRedaction()) onRedaction(event);
      else if (isSilentRunCheckpoint(parent, event)) {
        checkpoints.current.push(event);
        update();
      }
    };
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(ClientEvent.Sync, onSync);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    load();
    return () => {
      controller?.abort();
      checkpoints.current = [];
      room.off(RoomEvent.Redaction, onRedaction);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(ClientEvent.Sync, onSync);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [id, mx, parent, room]);

  const edits = checkpoints.current.filter((edit) => isUsableCheckpoint(room, parent, edit));
  const latest = getLatestEdit(parent, edits);
  return {
    content: resolveMessageEdits(parent, edits).content,
    phase: latest ? getSyncedReplyPhase(latest) : readReplyPhase(parent.getOriginalContent()),
  };
}
