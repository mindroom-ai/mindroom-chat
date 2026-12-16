import { useId, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { claimedUploadFilesAtom } from '../composer/pendingUploadSend';
import {
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  roomUploadAtomFamily,
} from '../composer/roomInputDrafts';
import { UploadStatus } from '../matrix/state/upload';
import {
  isLocalEchoEventId,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { composerStateKey } from '../navigation/conversationView';
import type { ThreadDragData } from '../navigation/secondThread';
import type { ThreadReadingMemory } from '../timeline/roomTimelineScroll';

type Draft = { key: string; view: string; readers: number; reading: ThreadReadingMemory };
type Store = ReturnType<typeof useStore>;
const identity = (roomId: string, rootId: string) => JSON.stringify([roomId, rootId]);

/** Only the mounted app views and the active scope's kept conversation lease transient drafts. */
class ThreadHandoff {
  drafts = new Map<string, Draft>();

  retained = new Map<string, number>();

  release(mx: MatrixClient, store: Store, key: string, roomId: string) {
    // The incoming slot registers in the same commit that the outgoing slot releases.
    queueMicrotask(() => {
      const draft = this.drafts.get(key);
      if (!draft || this.retained.has(key) || draft.readers) return;
      this.drafts.delete(key);
      const stateKey = composerStateKey(roomId, draft.view);
      const uploads = roomIdToUploadItemsAtomFamily(stateKey);
      const claimed = store.get(claimedUploadFilesAtom);
      for (const item of store.get(uploads)) {
        if (claimed.has(item.file)) continue;
        if (item.compression?.status === 'compressing') item.compression.cancel();
        const upload = store.get(roomUploadAtomFamily(item.file));
        if (upload.status === UploadStatus.Loading) mx.cancelUpload(upload.promise);
        roomUploadAtomFamily.remove(item.file);
      }
      roomIdToUploadItemsAtomFamily.remove(stateKey);
      roomIdToReplyDraftAtomFamily.remove(stateKey);
    });
  }
}

const handoffs = new WeakMap<MatrixClient, ThreadHandoff>();
const forClient = (mx: MatrixClient) => {
  const existing = handoffs.get(mx);
  if (existing) return existing;
  const handoff = new ThreadHandoff();
  handoffs.set(mx, handoff);
  return handoff;
};

export const saveThreadReadingPlace = (mx: MatrixClient, { roomId, rootId }: ThreadDragData) => {
  forClient(mx).drafts.get(identity(roomId, rootId))?.reading.capture?.();
};

export const useRetainKeptThread = (mx: MatrixClient, thread: ThreadDragData | undefined) => {
  const store = useStore();
  const roomId = thread?.roomId;
  const rootId = thread?.rootId;
  useLayoutEffect(() => {
    if (!roomId || !rootId) return undefined;
    const key = identity(roomId, rootId);
    const handoff = forClient(mx);
    handoff.retained.set(key, (handoff.retained.get(key) ?? 0) + 1);
    return () => {
      const readers = handoff.retained.get(key) ?? 0;
      if (readers <= 1) handoff.retained.delete(key);
      else handoff.retained.set(key, readers - 1);
      handoff.release(mx, store, key, roomId);
    };
  }, [mx, roomId, rootId, store]);
};

export const useAppThreadDraft = (
  mx: MatrixClient,
  room: Room,
  rootId: string,
  enabled: boolean
) => {
  const viewId = useId();
  const store = useStore();
  const key = identity(room.roomId, rootId);
  const handoff = forClient(mx);
  const last = useRef<{ room: Room; rootId: string; draft: Draft }>(undefined);
  const draft = useMemo(() => {
    if (!enabled) return undefined;
    const previous = last.current;
    // A pending root becoming confirmed is still the same editor and unsent reply.
    if (
      previous?.room === room &&
      isLocalEchoEventId(previous.rootId) &&
      resolveCanonicalThreadRootId(room, previous.rootId) === rootId
    )
      return previous.draft;
    return handoff.drafts.get(key) ?? { key, view: `${viewId}:${key}`, readers: 0, reading: {} };
  }, [enabled, handoff, key, room, rootId, viewId]);
  useLayoutEffect(() => {
    last.current = draft && { room, rootId, draft };
    if (!draft) return undefined;
    if (draft.key !== key) handoff.drafts.delete(draft.key);
    draft.key = key;
    handoff.drafts.set(key, draft);
    draft.readers += 1;
    return () => {
      draft.readers -= 1;
      handoff.release(mx, store, key, room.roomId);
    };
  }, [draft, handoff, key, mx, room, rootId, store]);
  return draft;
};
