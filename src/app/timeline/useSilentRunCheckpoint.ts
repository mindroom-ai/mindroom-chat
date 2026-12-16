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

const isUsableCheckpoint = (room: Room, parent: MatrixEvent, edit: MatrixEvent) => {
  const id = edit.getId();
  return !!id && isSilentRunCheckpoint(parent, edit) && !isKnownRedactedEventId(room, id);
};

/** Only mounted, leased live parents need replacement history. Audits are immutable. */
export function useSilentRunCheckpoint(room: Room, parent: MatrixEvent, id: string) {
  const mx = room.client;
  // The boolean distinguishes current sync arrivals from the replaceable server page.
  const checkpoints = useRef(new Map<MatrixEvent, boolean>());
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let controller: AbortController | undefined;
    const map = mx.getEventMapper({ decrypt: false });
    const edits = checkpoints.current;
    const update = () => {
      const usable = [...edits.keys()].filter((edit) => {
        if (isUsableCheckpoint(room, parent, edit)) return true;
        edits.delete(edit);
        return false;
      });
      for (const edit of getReleasableEdits(usable)) edits.delete(edit);
      refresh();
    };
    const load = async () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // Backward and untyped: encrypted replacements must be included too.
      const result = await fetchThreadRelationPage(mx, room.roomId, id, RelationType.Replace, {
        signal,
      }).catch(() => undefined);
      if (!result || signal.aborted) return;
      // SYNCING can arrive after a gap's live events. Replace only the fetched page.
      for (const [edit, synced] of edits) if (!synced) edits.delete(edit);
      for (const raw of result.chunk) {
        const edit = map({ ...raw, room_id: raw.room_id ?? room.roomId });
        if (!isUsableCheckpoint(room, parent, edit)) continue;
        if (!edits.has(edit)) edits.set(edit, false);
        void mx.decryptEventIfNeeded(edit).catch(() => undefined);
      }
      update();
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== SyncState.Syncing) void load();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      // Redactions may have fallen in the gap. Drop all pre-gap copies, synced or fetched, and
      // never rehydrate them from the SDK's bundled/applied edits or the shared sync cache.
      edits.clear();
      refresh();
      void load();
    };
    const onDecrypted = (edit: MatrixEvent) => {
      if (edits.has(edit)) update();
    };
    const onRedaction = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId || event.status || !event.isRedaction()) return;
      const redacts: unknown = event.event.redacts ?? event.getWireContent().redacts;
      if (redacts === id || typeof redacts !== 'string') return;
      // Withhold detached text while the server adjudicates. A failed read must not revive it.
      const copies = [...edits.keys()].filter((edit) => edit.getId() === redacts);
      if (!copies.length) return;
      for (const edit of copies) edits.delete(edit);
      refresh();
      void load();
    };
    const onEvent = (event: MatrixEvent) => {
      if (event.isRedaction()) onRedaction(event);
      else if (isUsableCheckpoint(room, parent, event)) {
        edits.set(event, true);
        update();
      }
    };
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(ClientEvent.Sync, onSync);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    // On mount only, seed from the current raw segment. Never replay the retained side of a gap.
    for (const edit of room.getLiveTimeline().getEvents()) {
      if (isUsableCheckpoint(room, parent, edit)) edits.set(edit, true);
    }
    if (edits.size) update();
    void load();
    return () => {
      controller?.abort();
      edits.clear();
      room.off(RoomEvent.Redaction, onRedaction);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(ClientEvent.Sync, onSync);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [id, mx, parent, room]);

  const edits = [...checkpoints.current.keys()].filter((edit) =>
    isUsableCheckpoint(room, parent, edit)
  );
  const latest = getLatestEdit(parent, edits);
  const { content, shown } = resolveMessageEdits(parent, edits);
  return {
    content,
    phase:
      (latest && getSyncedReplyPhase(latest)) ??
      readReplyPhase((shown ?? parent).getOriginalContent()),
  };
}
