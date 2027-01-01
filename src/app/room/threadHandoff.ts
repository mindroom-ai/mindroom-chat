import { useId, useLayoutEffect, useMemo } from 'react';
import { atom, useStore } from 'jotai';
import {
  EventStatus,
  RoomEvent,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { pendingUploadSendsAtom } from '../composer/pendingUploadSend';
import {
  appThreadDictationSendKey,
  appThreadDraftsAtom,
  composerReplyDraftAtom,
  composerUploadItemsAtom,
  detachedDictationSendsAtom,
  discardAppThreadComposerDraft,
  getRoomInputDraftKey,
  voiceComposerKey,
  type AppThreadDraft,
} from '../composer/roomInputDrafts';
import { disposeDraftUploadSends } from '../composer/useRoomInputSendSessionController';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { isLocalEchoEventId } from '../event-store/threads/threadRouteUtils';
import type { ThreadDragData } from '../navigation/secondThread';
import { isNativeIOS } from '../native/nativeSso';
import type { ThreadReadingMemory } from '../timeline/roomTimelineScroll';

type Store = ReturnType<typeof useStore>;
const identity = (roomId: string, rootId: string) =>
  voiceComposerKey({ roomId, threadId: rootId, threadView: true });

// Reading memory has only presentation leases, unlike the unsent work on the same handle.
const readings = new WeakMap<AppThreadDraft, ThreadReadingMemory>();
type ReadingSnapshot = Pick<
  ThreadReadingMemory,
  'place' | 'openTurnEventIds' | 'activityDisclosureKeys'
>;
const recentReadings = new WeakMap<MatrixClient, Map<string, ReadingSnapshot>>();
const rememberReading = (mx: MatrixClient, key: string, memory?: ThreadReadingMemory) => {
  if (!memory || !isNativeIOS()) return;
  const { place, openTurnEventIds, activityDisclosureKeys } = memory;
  const places = recentReadings.get(mx) ?? new Map<string, ReadingSnapshot>();
  places.delete(key);
  if (place || openTurnEventIds?.size || activityDisclosureKeys?.length)
    places.set(key, { place, openTurnEventIds, activityDisclosureKeys });
  if (places.size > 20) places.delete(places.keys().next().value!);
  recentReadings.set(mx, places);
};

const retained = new WeakMap<MatrixClient, Map<string, number>>();
const keptThreads = (mx: MatrixClient) => {
  const kept = retained.get(mx) ?? new Map<string, number>();
  retained.set(mx, kept);
  return kept;
};

const createDraft = (
  mx: MatrixClient,
  store: Store,
  room: Room,
  rootId: string,
  view: string
): AppThreadDraft => {
  const { roomId } = room;
  let key = identity(roomId, rootId);
  const uploads = composerUploadItemsAtom(roomId, view);
  const reply = composerReplyDraftAtom(roomId, view);
  const draftKey = () => getRoomInputDraftKey(mx.getUserId() ?? '', roomId, rootId);
  const work = atom(
    (get) =>
      !!get(reply) ||
      get(uploads).length > 0 ||
      get(uploads.pendingStaging) > 0 ||
      get(detachedDictationSendsAtom).has(appThreadDictationSendKey(draftKey())) ||
      get(pendingUploadSendsAtom).has(draftKey())
  );
  let readers = 0;
  let stop: (() => void) | undefined;
  const publish = (nextKey?: string) => {
    const drafts = new Map(store.get(appThreadDraftsAtom));
    if (drafts.get(key) === draft) drafts.delete(key);
    if (nextKey) {
      key = nextKey;
      drafts.set(key, draft);
    }
    store.set(appThreadDraftsAtom, drafts);
  };
  const onEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (event, _room, oldId) => {
    if (oldId !== rootId) return;
    if (event.status === EventStatus.CANCELLED) return draft.dispose();
    const confirmed = event.getId();
    if (!confirmed || isLocalEchoEventId(confirmed)) return;
    room.off(RoomEvent.LocalEchoUpdated, onEcho);
    rootId = confirmed;
    publish(identity(roomId, confirmed));
  };
  const draft: AppThreadDraft = {
    client: mx,
    view,
    board: uploads,
    getDraftKey: () => (stop ? draftKey() : undefined),
    mount: () => {
      readers += 1;
      if (!stop && !isClientDeactivated(mx)) {
        const unsubscribe = store.sub(work, draft.prune);
        if (isLocalEchoEventId(rootId)) room.on(RoomEvent.LocalEchoUpdated, onEcho);
        const unbind = onClientDeactivate(mx, draft.dispose);
        stop = () => {
          unsubscribe();
          unbind();
          if (isLocalEchoEventId(rootId)) room.off(RoomEvent.LocalEchoUpdated, onEcho);
        };
        publish(key);
      }
      return () => {
        readers -= 1;
        draft.prune();
      };
    },
    prune: () => {
      // A swap can acquire the outgoing view's handle later in the same commit.
      queueMicrotask(() => {
        if (!stop || readers || keptThreads(mx).has(key)) return;
        rememberReading(mx, key, readings.get(draft));
        readings.delete(draft);
        if (!store.get(work)) draft.dispose();
      });
    },
    dispose: () => {
      if (!stop) return;
      stop();
      stop = undefined;
      publish();
      readings.delete(draft);
      const pending = store.get(pendingUploadSendsAtom).get(draftKey());
      if (pending?.room === room) pending.finish('dispose');
      const items = store.get(uploads);
      disposeDraftUploadSends(mx, items);
      discardAppThreadComposerDraft(mx, store, roomId, view, items);
    },
  };
  return draft;
};

export const saveThreadReadingPlace = (
  mx: MatrixClient,
  store: Store,
  { roomId, rootId }: ThreadDragData
) => {
  const draft = store.get(appThreadDraftsAtom).get(identity(roomId, rootId));
  if (draft?.client === mx) readings.get(draft)?.capture?.();
};

export const useRetainKeptThread = (mx: MatrixClient, thread: ThreadDragData | undefined) => {
  const store = useStore();
  const roomId = thread?.roomId;
  const rootId = thread?.rootId;
  useLayoutEffect(() => {
    if (!roomId || !rootId) return undefined;
    const key = identity(roomId, rootId);
    const kept = keptThreads(mx);
    kept.set(key, (kept.get(key) ?? 0) + 1);
    return () => {
      const readers = kept.get(key) ?? 1;
      if (readers <= 1) kept.delete(key);
      else kept.set(key, readers - 1);
      const draft = store.get(appThreadDraftsAtom).get(key);
      if (draft?.client === mx) draft.prune();
    };
  }, [mx, roomId, rootId, store]);
};

export const useAppThreadDraft = (
  mx: MatrixClient,
  room: Room,
  rootId: string,
  enabled: boolean,
  { forkDraftId, restoreReadingPlace }: { forkDraftId?: string; restoreReadingPlace?: boolean } = {}
) => {
  const viewId = useId();
  const store = useStore();
  const draftId = forkDraftId ?? rootId;
  const key = identity(room.roomId, draftId);
  const draft = useMemo(() => {
    if (!enabled) return undefined;
    const existing = store.get(appThreadDraftsAtom).get(key);
    return existing?.client === mx
      ? existing
      : createDraft(mx, store, room, draftId, `${viewId}:${key}`);
  }, [draftId, enabled, key, mx, room, store, viewId]);
  const recalled =
    !forkDraftId && restoreReadingPlace ? recentReadings.get(mx)?.get(key) : undefined;
  useLayoutEffect(() => draft?.mount(), [draft]);
  useLayoutEffect(() => {
    if (draft && recalled) recentReadings.get(mx)?.delete(key);
  }, [draft, key, mx, recalled]);
  if (!draft) return undefined;
  // A fork's preview does not remember a place in either the parent or the new thread.
  if (forkDraftId) return { view: draft.view, reading: undefined, getDraftKey: draft.getDraftKey };
  const reading: ThreadReadingMemory = readings.get(draft) ?? {
    place: recalled?.place,
    recalledTurnEventIds: recalled?.openTurnEventIds,
    recalledActivityDisclosureKeys: recalled?.activityDisclosureKeys,
  };
  readings.set(draft, reading);
  return { view: draft.view, reading, getDraftKey: draft.getDraftKey };
};
