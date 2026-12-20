import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { TUploadContent } from '../matrix/matrix';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { isEmptyEditor } from '../editor/utils';
import { captureAccountGuard } from './capture/liveCapture';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import {
  pendingUploadRecoveryWritesAtom,
  takeSendDraftSnapshot,
  type PendingUploadStop,
  type SendDraftSnapshot,
} from './pendingUploadSend';
import type { AttachmentBatch, RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  captionBoardAtomFamily,
  registeredBoardView,
  parkUploadDraft,
  adoptUploadDraft,
  captureDraftGeneration,
  composerOfferAtom,
  isDraftSessionRetained,
  readStoredMsgDraft,
  restoreTextToDraft,
  type RecoverableReply,
} from './roomInputDrafts';

export const captureUploadRecovery = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  key: string,
  roomId: string,
  reply?: RecoverableReply
) => {
  const sameAccount = captureAccountGuard(store);
  const current = captureDraftGeneration(mx.getUserId() ?? '');
  const owner = getActiveSession()?.sessionId;
  const mayRecover = () => current() && (owner ? isDraftSessionRetained(owner) : sameAccount());
  return { store, mx, key, roomId, owner, sameAccount, mayRecover, reply };
};

export type UploadDraftRecovery = ReturnType<typeof captureUploadRecovery> & {
  adopted?: true;
};

export const captureAdoptedUploadRecovery = (
  recovery: UploadDraftRecovery,
  origin: RoomInputAttachmentAccess
): UploadDraftRecovery | undefined => {
  const { store, key } = recovery;
  return origin.board && store.get(captionBoardAtomFamily(key)) === origin.board
    ? { ...recovery, adopted: true }
    : undefined;
};

export const companionRemainder = (
  batch: AttachmentBatch | undefined,
  externalVoice?: TUploadContent
) =>
  (batch?.items ?? []).filter(
    ({ file, originalFile }) => file !== externalVoice && originalFile !== externalVoice
  );

/** Rollback before or after delivery starts. Non-batch text keeps its usual restore path. */
export const settleUploadDraft = (
  draft: SendDraftSnapshot | undefined,
  stop: PendingUploadStop,
  origin: Pick<RoomInputAttachmentAccess, 'board' | 'release'>,
  batch?: AttachmentBatch,
  destination?: { key: string; confirmed?: boolean },
  sent = false,
  endBatch = true
) => {
  const caption = takeSendDraftSnapshot(draft, stop, batch);
  const recovery = draft?.recovery;
  const moved = !!(recovery && (recovery.adopted || destination));
  if (!recovery || !moved || !recovery.mayRecover()) {
    if (endBatch) batch?.settle();
    return { caption: recovery && !recovery.mayRecover() ? undefined : caption, moved };
  }

  const { store, mx, roomId, sameAccount, mayRecover, adopted } = recovery;
  const key = destination?.key ?? recovery.key;
  const fragment = caption && !isEmptyEditor({ children: caption }) ? caption : [];
  const reply = key === recovery.key && !sent ? recovery.reply : undefined;
  const survivors = () => companionRemainder(batch, draft?.externalVoice);
  const publish = () => {
    if (!mayRecover()) return;
    batch?.pruneWithdrawnPastes(fragment);
    const items = survivors();
    const live = stop === 'restore' && sameAccount() && !isClientDeactivated(mx);
    const board = origin.board;
    const view = live && adopted && board ? registeredBoardView(store.get, key, board) : undefined;
    const files = new Set(items.map(({ file }) => file));
    const offer = {
      key,
      fragment,
      reply: adopted && live && fragment.length ? reply : undefined,
      items: live ? items : [],
    };
    if (
      view !== undefined &&
      board &&
      items.every((item) => store.get(board).includes(item)) &&
      store.get(
        composerOfferAtom(key, [], resolveCanonicalThreadRootId, {
          board,
          files,
          voice: draft?.externalVoice,
          reply,
        })
      ) === 'empty' &&
      (!fragment.length || !readStoredMsgDraft(key).length)
    ) {
      if (fragment.length || items.length) adoptUploadDraft(store, board, offer, view);
      return;
    }
    if (live) origin.release(roomId, [...files]);
    if (
      (live && items.length) ||
      (fragment.length && (adopted || destination?.confirmed || items.length))
    )
      parkUploadDraft(store, offer);
    else if (fragment.length) restoreTextToDraft(store, key, fragment);
  };
  const names = getRoomInputPasteMarkerFileNames(fragment);
  // Only prepared, undelivered pastes with a surviving marker may be kept.
  const pastes = survivors().flatMap(({ metadata, originalFile, prepError }) => {
    const name = metadata.mindroomPasteAttachment?.fileName;
    return name && names.has(name) && !prepError && originalFile instanceof Blob
      ? [{ name, originalFile }]
      : [];
  });
  if (!batch || !pastes.length) {
    try {
      publish();
    } finally {
      batch?.settle();
    }
  } else {
    const userId = mx.getUserId() ?? '';
    const write = { key, batch };
    store.set(pendingUploadRecoveryWritesAtom, (writes) => [...writes, write]);
    const movePastes = async () => {
      const texts = await readKeptPasteTexts(
        userId,
        pastes.map(({ name }) => name)
      );
      if (!mayRecover()) return;
      // The origin row may have been pruned. Keep the captured UTF-8 bytes, including a BOM.
      await Promise.all(
        pastes.map(async ({ name, originalFile }) => {
          if (texts.has(name)) return;
          const bytes = await originalFile.arrayBuffer().catch(() => undefined);
          if (bytes) texts.set(name, new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
        })
      );
      if (mayRecover()) await keepPasteTexts(userId, key, texts, mayRecover);
      publish();
    };
    void movePastes().finally(() => {
      batch.settle();
      store.set(pendingUploadRecoveryWritesAtom, (writes) =>
        writes.filter((entry) => entry !== write)
      );
    });
  }
  return { caption, moved };
};
