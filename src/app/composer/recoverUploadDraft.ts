import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { isEmptyEditor } from '../editor/utils';
import type { TUploadItem } from '../matrix/state/upload';
import { captureAccountGuard } from './capture/liveCapture';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import { pendingUploadRecoveryWritesAtom } from './pendingUploadSend';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  adoptedCaptionBoardAtomFamily,
  adoptedCaptionOf,
  captureDraftGeneration,
  composerOfferAtom,
  isDraftSessionRetained,
  getBlockedCaptionDraftKey,
  restoreTextToDraft,
  roomIdToMsgDraftAtomFamily,
} from './roomInputDrafts';

export const captureUploadRecovery = (store: ReturnType<typeof createStore>, userId: string) => {
  const sameAccount = captureAccountGuard(store);
  const current = captureDraftGeneration(userId);
  const owner = getActiveSession()?.sessionId;
  return () => current() && (owner ? isDraftSessionRetained(owner) : sameAccount());
};

export type AdoptedCaptionRollback = (
  caption: Descendant[] | undefined,
  owner?: RoomInputAttachmentAccess | null
) => void;

/** Take only a caption attached to this board, before a send empties the shared draft. */
export const captureAdoptedCaptionRollback = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  userId: string,
  key: string,
  roomId: string,
  origin: RoomInputAttachmentAccess
): AdoptedCaptionRollback | undefined => {
  const binding = store.get(adoptedCaptionBoardAtomFamily(key));
  if (!binding || binding.board !== origin.board) return undefined;
  const { token, board } = binding;
  const items = store.get(board);
  const belongs = (item: TUploadItem) => adoptedCaptionOf.get(item) === token;
  if (!items.some(belongs)) return undefined;
  const mayRecover = captureUploadRecovery(store, userId);
  const sameAccount = captureAccountGuard(store);
  const draft = roomIdToMsgDraftAtomFamily(key);
  const eligible = composerOfferAtom(key, [], resolveCanonicalThreadRootId, { adopted: token });
  return (caption, owner = origin) =>
    offerUploadRecovery(store, userId, key, caption, items, mayRecover, (fragment) => {
      const current = sameAccount() && !isClientDeactivated(mx) ? owner?.board : undefined;
      const live = current && store.get(current);
      if (current && live?.some(belongs)) {
        if (store.get(eligible) === 'empty' && live.every(belongs)) {
          store.set(adoptedCaptionBoardAtomFamily(key), { board: current, token });
          store.set(draft, fragment);
          return;
        }
        const files = live.filter(belongs).map(({ file }) => file);
        owner?.restage?.(roomId, files, key);
      }
      restoreTextToDraft(store, getBlockedCaptionDraftKey(key), fragment);
    });
};

/** Offer one failed caption, together with its live board and any recoverable pastes. */
export const offerUploadRecovery = (
  store: ReturnType<typeof createStore>,
  userId: string,
  draftKey: string,
  caption: Descendant[] | undefined,
  unsent: readonly TUploadItem[],
  mayRecover: () => boolean,
  restore = (fragment: Descendant[]) =>
    restoreTextToDraft(store, getBlockedCaptionDraftKey(draftKey), fragment)
): void => {
  if (!caption || isEmptyEditor({ children: caption }) || !mayRecover()) return;
  const publish = () => {
    if (mayRecover()) restore(caption);
  };
  const names = getRoomInputPasteMarkerFileNames(caption);
  // Only prepared, undelivered pastes with a surviving marker may be kept.
  const pastes = unsent.flatMap(({ metadata, originalFile, prepError }) => {
    const name = metadata.mindroomPasteAttachment?.fileName;
    return name && names.has(name) && !prepError && originalFile instanceof Blob
      ? [{ name, originalFile }]
      : [];
  });
  if (pastes.length === 0) {
    publish();
    return;
  }
  const trackWrite = (delta: number) =>
    store.set(pendingUploadRecoveryWritesAtom, (current) => {
      const next = new Map(current);
      const count = (next.get(draftKey) ?? 0) + delta;
      if (count) next.set(draftKey, count);
      else next.delete(draftKey);
      return next;
    });
  trackWrite(1);
  const movePastes = async () => {
    const texts = await readKeptPasteTexts(
      userId,
      pastes.map(({ name }) => name)
    );
    if (!mayRecover()) return;
    // Reopening the room first can prune an origin row. Its captured original still has the bytes.
    await Promise.all(
      pastes.map(async ({ name, originalFile }) => {
        if (texts.has(name)) return;
        const text = await originalFile.text().catch(() => undefined);
        if (text !== undefined) texts.set(name, text);
      })
    );
    if (mayRecover()) await keepPasteTexts(userId, draftKey, texts, mayRecover);
    publish();
  };
  void movePastes().finally(() => trackWrite(-1));
};
