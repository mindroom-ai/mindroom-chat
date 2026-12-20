import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { isEmptyEditor } from '../editor/utils';
import type { TUploadContent } from '../matrix/matrix';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { captureAccountGuard } from './capture/liveCapture';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import {
  pendingUploadRecoveryWritesAtom,
  type PendingUploadStop,
  type SendDraftSnapshot,
} from './pendingUploadSend';
import type { AttachmentBatch, RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  captionBoardAtomFamily,
  captureDraftGeneration,
  isDraftSessionRetained,
  readStoredMsgDraft,
  restoreTextToDraft,
  type RecoverableReply,
} from './roomInputDrafts';
import {
  registeredBoardView,
  parkUploadDraft,
  adoptUploadDraft,
  composerOfferAtom,
} from './uploadDraftOffers';

/** Project the recoverable draft, not the press-time caption and its attachment expectations. */
export const projectDraft = (fragment?: Descendant[], batch?: AttachmentBatch) => {
  batch?.pruneWithdrawnPastes(fragment);
  return fragment && !isEmptyEditor({ children: fragment }) ? fragment : undefined;
};

export const takeSendDraftSnapshot = (
  draft?: SendDraftSnapshot,
  stop?: PendingUploadStop,
  batch?: AttachmentBatch
) => {
  if (!draft) return undefined;
  const fragment = (stop === 'dispose' ? draft.fragmentOnDispose : undefined) ?? draft.fragment;
  draft.fragment = draft.fragmentOnDispose = undefined;
  return projectDraft(fragment, batch);
};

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
  sent = false
) => {
  const caption = takeSendDraftSnapshot(draft, stop, batch);
  const recovery = draft?.recovery;
  const moved = !!(recovery && (recovery.adopted || destination));
  const denied = recovery && !recovery.mayRecover();
  if (!recovery || !moved || denied) {
    batch?.settle();
    return { caption: denied ? undefined : caption, moved };
  }

  const { store, mx, roomId, sameAccount, mayRecover, adopted } = recovery;
  const key = destination?.key ?? recovery.key;
  const survivors = () => companionRemainder(batch, draft?.externalVoice);
  const publish = (fragment: NonNullable<typeof caption> = []) => {
    if (!mayRecover()) return;
    const items = survivors();
    const live = stop === 'restore' && sameAccount() && !isClientDeactivated(mx);
    const reply =
      fragment.length && adopted && live && key === recovery.key && !sent
        ? recovery.reply
        : undefined;
    const board = origin.board;
    const view = live && adopted && board ? registeredBoardView(store.get, key, board) : undefined;
    const files = new Set(items.map(({ file }) => file));
    const offer = { key, fragment, reply, items: live ? items : [] };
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
  const names = getRoomInputPasteMarkerFileNames(caption ?? []);
  // Only prepared, undelivered pastes with a surviving marker may be kept.
  const pastes = survivors().flatMap(({ metadata, originalFile, prepError }) => {
    const name = metadata.mindroomPasteAttachment?.fileName;
    return name && names.has(name) && !prepError && originalFile instanceof Blob
      ? [{ name, originalFile }]
      : [];
  });
  if (!batch || !pastes.length) {
    try {
      publish(caption);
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
      publish(projectDraft(caption, batch));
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
