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
import { getSyncedEdit, getSyncedReplyPhase, onSyncedEdit } from '../matrix/client/syncedEdits';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { readReplyPhase } from '../matrix/protocol/aiRun';
import { isSilentRunCheckpoint } from '../matrix/protocol/silentScheduleRun';
import { collectMessageEdits, getLatestEdit, resolveMessageEdits } from '../matrix/room';

const NO_EDITS: MatrixEvent[] = [];

/** Only mounted, leased live parents need replacement history. Audits are immutable. */
export function useSilentRunCheckpoint(room: Room, parent: MatrixEvent, id: string) {
  const mx = room.client;
  const fetched = useRef<MatrixEvent[]>(NO_EDITS);
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let controller = new AbortController();
    const map = mx.getEventMapper({ decrypt: false });
    const load = () => {
      controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      // Backward: the newest checkpoints are first. A type filter would miss encrypted edits.
      void fetchThreadRelationPage(mx, room.roomId, id, RelationType.Replace, { signal }).then(
        ({ chunk }) => {
          if (signal.aborted) return;
          fetched.current = chunk
            .map((raw) => map({ ...raw, room_id: raw.room_id ?? room.roomId }))
            .filter((edit) => isSilentRunCheckpoint(parent, edit));
          refresh();
          for (const edit of fetched.current)
            void mx.decryptEventIfNeeded(edit).catch(() => undefined);
        },
        () => undefined
      );
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== SyncState.Syncing) load();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      // The gap may have contained redactions of detached checkpoints. Do not retain their text
      // while the replacement history reloads, or if the request fails.
      fetched.current = NO_EDITS;
      refresh();
      load();
    };
    const onDecrypted = (edit: MatrixEvent) => {
      if (fetched.current.includes(edit)) refresh();
    };
    const onRedaction = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId || !event.isRedaction()) return;
      const redacts: unknown = event.event.redacts ?? event.getWireContent().redacts;
      if (redacts === id || typeof redacts !== 'string') return;
      // The server can adjudicate redactions of checkpoints that the SDK only knows by ID.
      if (fetched.current.some((edit) => edit.getId() === redacts)) load();
      refresh();
    };
    const offEdits = onSyncedEdit((client, edit, target) => {
      if (client === mx && target === id && isSilentRunCheckpoint(parent, edit)) refresh();
    });
    parent.on(MatrixEventEvent.Replaced, refresh);
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onRedaction);
    mx.on(ClientEvent.Sync, onSync);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    load();
    return () => {
      controller.abort();
      offEdits();
      parent.off(MatrixEventEvent.Replaced, refresh);
      room.off(RoomEvent.Redaction, onRedaction);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onRedaction);
      mx.off(ClientEvent.Sync, onSync);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [id, mx, parent, room]);

  const edits = [
    ...collectMessageEdits(id, parent, room.getUnfilteredTimelineSet(), getSyncedEdit(id, mx)),
    ...fetched.current,
  ].filter((edit) => {
    const editId = edit.getId();
    return !!editId && !isKnownRedactedEventId(room, editId) && isSilentRunCheckpoint(parent, edit);
  });
  const latest = getLatestEdit(parent, edits);
  return {
    content: resolveMessageEdits(parent, edits).content,
    phase: latest ? getSyncedReplyPhase(latest) : readReplyPhase(parent.getOriginalContent()),
  };
}
