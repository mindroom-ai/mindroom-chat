import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { isEmptyEditor } from '../editor/utils';
import type { TUploadItem } from '../matrix/state/upload';
import type { TUploadContent } from '../matrix/matrix';
import { captureAccountGuard } from './capture/liveCapture';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import { pendingUploadRecoveryWritesAtom } from './pendingUploadSend';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  adoptedCaptionBoardAtomFamily,
  adoptedCaptionOf,
  bindAdoptedCaption,
  captureDraftGeneration,
  composerOfferAtom,
  isDraftSessionRetained,
  isDetachedComposerBoard,
  getBlockedCaptionDraftKey,
  restoreTextToDraft,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
} from './roomInputDrafts';

export const captureUploadRecovery = (store: ReturnType<typeof createStore>, userId: string) => {
  const sameAccount = captureAccountGuard(store);
  const current = captureDraftGeneration(userId);
  const owner = getActiveSession()?.sessionId;
  return () => current() && (owner ? isDraftSessionRetained(owner) : sameAccount());
};

export type UploadDraftRecovery = (
  caption: Descendant[] | undefined,
  items: readonly TUploadItem[],
  origin?: RoomInputAttachmentAccess,
  voice?: TUploadContent
) => void;

export const captureAdoptedUploadRecovery = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  key: string,
  roomId: string,
  origin: RoomInputAttachmentAccess
): UploadDraftRecovery | undefined => {
  const binding = store.get(adoptedCaptionBoardAtomFamily(key));
  if (
    !binding ||
    binding.board !== origin.board ||
    !store.get(binding.board).some((item) => adoptedCaptionOf.get(item) === binding.token)
  )
    return undefined;
  return createUploadDraftRecovery(
    store,
    mx,
    key,
    roomId,
    captureUploadRecovery(store, mx.getUserId() ?? ''),
    true
  );
};

/** The submission supplies its surviving items, not a snapshot of the old editor's board. */
export const createUploadDraftRecovery = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  key: string,
  roomId: string,
  mayRecover: () => boolean,
  returnInPlace = false
): UploadDraftRecovery => {
  const sameAccount = captureAccountGuard(store);
  return (caption, items, origin, voice) => {
    if (!mayRecover()) return;
    const fragment = caption && !isEmptyEditor({ children: caption }) ? caption : undefined;
    const board = origin?.board;
    const wasStaged = new Set(board && store.get(board).map(({ file }) => file));
    const publish = () => {
      if (!mayRecover()) return;
      if (origin && sameAccount() && !isClientDeactivated(mx)) {
        const staged = board && store.get(board);
        const filesOnBoard = new Set(staged?.map(({ file }) => file));
        const remaining = items.filter(
          ({ file }) => !wasStaged.has(file) || filesOnBoard.has(file)
        );
        const files = new Set(remaining.map(({ file }) => file));
        if (
          returnInPlace &&
          board &&
          !isDetachedComposerBoard(board) &&
          remaining.every(({ file }) => filesOnBoard.has(file)) &&
          store.get(
            composerOfferAtom(key, [], resolveCanonicalThreadRootId, { board, files, voice })
          ) === 'empty'
        ) {
          if (fragment) {
            if (remaining.length) bindAdoptedCaption(store, key, board, remaining);
            store.set(roomIdToMsgDraftAtomFamily(key), fragment);
          }
          return;
        }
        origin.release(roomId, [...files]);
        if (remaining.length)
          store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: remaining });
      }
      if (fragment) restoreTextToDraft(store, getBlockedCaptionDraftKey(key), fragment);
    };
    if (!fragment) return publish();
    const userId = mx.getUserId() ?? '';
    const names = getRoomInputPasteMarkerFileNames(fragment);
    // Only prepared, undelivered pastes with a surviving marker may be kept.
    const pastes = items.flatMap(({ metadata, originalFile, prepError }) => {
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
        const count = (next.get(key) ?? 0) + delta;
        if (count) next.set(key, count);
        else next.delete(key);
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
      if (mayRecover()) await keepPasteTexts(userId, key, texts, mayRecover);
      publish();
    };
    void movePastes().finally(() => trackWrite(-1));
  };
};
