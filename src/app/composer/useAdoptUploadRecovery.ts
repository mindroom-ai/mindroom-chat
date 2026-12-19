import { atom, useStore } from 'jotai';
import { useLayoutEffect } from 'react';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import type { TUploadItem } from '../matrix/state/upload';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import {
  adoptedCaptionBoardAtomFamily,
  captureDraftGeneration,
  composerOfferAtom,
  getBlockedCaptionDraftKey,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type StagedList,
} from './roomInputDrafts';

/** The first eligible thread composer takes the parked batch and its caption once. */
export const useAdoptUploadRecovery = ({
  draftKey,
  view,
  roomId,
  userId,
  enabled,
  durable,
  itemsAtom,
  active,
  append,
  prepareKeptPastes,
  onMissingPastes,
}: {
  draftKey?: string;
  view?: string;
  roomId: string;
  userId: string;
  enabled: boolean;
  durable: boolean;
  itemsAtom: StagedList;
  active: () => boolean;
  append: (roomId: string, items: TUploadItem[]) => void;
  prepareKeptPastes: (wanted: string[], key: string) => Promise<TUploadItem[]>;
  onMissingPastes: () => void;
}) => {
  const store = useStore();
  useLayoutEffect(() => {
    if (!enabled || !draftKey || !view) return undefined;
    const parked = roomIdToUploadItemsAtomFamily(draftKey);
    const draft = roomIdToMsgDraftAtomFamily(draftKey);
    const blockedCaption = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(draftKey));
    const eligibility = composerOfferAtom(
      draftKey,
      [],
      resolveCanonicalThreadRootId,
      undefined,
      view
    );
    const ready = atom((get) => {
      if (get(parked.pendingStaging)) return false;
      const blocked = get(blockedCaption).length > 0;
      if (!get(parked).length && !blocked) return false;
      // Non-app views still recover their own legacy offscreen sends as before.
      if (!durable && !blocked) return true;
      return get(eligibility) === 'empty';
    });
    let disposed = false;
    const sameGeneration = captureDraftGeneration(userId);
    const adopt = async () => {
      if (disposed || !active() || !store.get(ready)) return;
      const caption = store.get(blockedCaption);
      const parkedPastes = new Set(
        store.get(parked).map((item) => item.metadata.mindroomPasteAttachment?.fileName)
      );
      const missing = [...getRoomInputPasteMarkerFileNames(caption)].filter(
        (name) => !parkedPastes.has(name)
      );
      const restored = missing.length ? await prepareKeptPastes(missing, draftKey) : [];
      if (
        disposed ||
        !sameGeneration() ||
        !active() ||
        !store.get(ready) ||
        (missing.length > 0 && store.get(blockedCaption) !== caption)
      )
        return;
      const staged = new Set(store.get(itemsAtom).map((item) => item.file));
      const items = [...store.get(parked), ...restored.filter((item) => !item.prepError)].filter(
        (item) => !staged.has(item.file)
      );
      store.set(parked, { type: 'RESET' });
      append(roomId, items);
      if (caption.length) {
        if (items.length)
          store.set(adoptedCaptionBoardAtomFamily(draftKey), {
            board: itemsAtom,
            originals: new WeakSet(items.map((item) => item.originalFile)),
          });
        store.set(draft, caption);
        store.set(blockedCaption, []);
        if (missing.length) onMissingPastes();
      }
    };
    // Recheck after Slate saves and the voice view registers in layout. Cleanup revokes a queued
    // adoption when its view leaves on Back or a step.
    const scheduleAdoption = () => {
      if (store.get(ready)) queueMicrotask(() => void adopt().catch(() => undefined));
    };
    const unsubscribe = store.sub(ready, scheduleAdoption);
    scheduleAdoption();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [
    append,
    active,
    draftKey,
    durable,
    itemsAtom,
    onMissingPastes,
    enabled,
    prepareKeptPastes,
    roomId,
    store,
    userId,
    view,
  ]);
};
