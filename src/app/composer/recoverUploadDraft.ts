import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { isEmptyEditor } from '../editor/utils';
import type { TUploadContent } from '../matrix/matrix';
import { captureAccountGuard } from './capture/liveCapture';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import {
  pendingUploadRecoveryWritesAtom,
  takeSendDraftSnapshot,
  type PendingUploadStop,
  type SendDraftSnapshot,
} from './pendingUploadSend';
import { trackedAttachments, type RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  adoptedCaptionBoardAtomFamily,
  adoptedCaptionOf,
  publishAdoptedCaption,
  captureDraftGeneration,
  composerOfferAtom,
  isDraftSessionRetained,
  getBlockedCaptionDraftKey,
  parkedUploadReplies,
  readStoredMsgDraft,
  restoreTextToDraft,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  type AdoptedCaption,
  type ReplySelection,
} from './roomInputDrafts';

export const captureUploadRecovery = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  key: string,
  roomId: string,
  reply?: ReplySelection
) => {
  const sameAccount = captureAccountGuard(store);
  const current = captureDraftGeneration(mx.getUserId() ?? '');
  const owner = getActiveSession()?.sessionId;
  const mayRecover = () => current() && (owner ? isDraftSessionRetained(owner) : sameAccount());
  return { store, mx, key, roomId, owner, sameAccount, mayRecover, reply };
};

export type UploadDraftRecovery = ReturnType<typeof captureUploadRecovery> & {
  adopted?: AdoptedCaption;
  replyTaken?: true;
};

export const captureAdoptedUploadRecovery = (
  recovery: UploadDraftRecovery,
  origin: RoomInputAttachmentAccess
): UploadDraftRecovery | undefined => {
  const { store, key } = recovery;
  const binding = store.get(adoptedCaptionBoardAtomFamily(key));
  return binding &&
    binding.board === origin.board &&
    store.get(binding.board).some((item) => adoptedCaptionOf.get(item) === binding.token)
    ? { ...recovery, adopted: binding.token }
    : undefined;
};

export type UploadRemainder = {
  origin: Pick<RoomInputAttachmentAccess, 'board' | 'snapshot' | 'release'>;
  files: Iterable<TUploadContent>;
  sent?: ReadonlySet<TUploadContent>;
};

export const unsentUploadDraftItems = (
  { origin, files, sent }: UploadRemainder,
  { roomId, adopted }: UploadDraftRecovery,
  externalVoice?: TUploadContent
) => {
  const snapshot = origin.snapshot(roomId);
  const tracked = trackedAttachments(snapshot);
  const selected = new Set(files);
  if (adopted) {
    // Preparation can leave an adopted file on the board without admitting it to the session.
    tracked.forEach((item) => {
      if (adoptedCaptionOf.get(item) === adopted) selected.add(item.file);
    });
  }
  return [...selected].flatMap((file) => {
    const item = tracked.get(file);
    return item &&
      item.file !== externalVoice &&
      item.originalFile !== externalVoice &&
      !sent?.has(file)
      ? [item]
      : [];
  });
};

/** Rollback before or after delivery starts. Non-batch text keeps its usual restore path. */
export const settleUploadDraft = (
  draft: SendDraftSnapshot | undefined,
  stop: PendingUploadStop,
  source: UploadRemainder,
  destination?: { key: string; confirmed?: boolean }
) => {
  const caption = takeSendDraftSnapshot(draft, stop);
  const recovery = draft?.recovery;
  const moved = !!(recovery && (recovery.adopted || destination));
  if (!recovery) return { caption, moved };
  const { store, mx, roomId, mayRecover, sameAccount, adopted } = recovery;
  if (!mayRecover()) return { caption: undefined, moved };
  if (!moved) return { caption, moved };

  const key = destination?.key ?? recovery.key;
  const fragment = caption && !isEmptyEditor({ children: caption }) ? caption : undefined;
  const reply = key === recovery.key && !source.sent?.size ? recovery.reply : undefined;
  const items = unsentUploadDraftItems(source, recovery, draft?.externalVoice);
  const board = source.origin.board;
  const wasStaged = new Set(board && store.get(board).map(({ file }) => file));
  const publish = () => {
    if (!mayRecover()) return;
    if (stop === 'restore' && sameAccount() && !isClientDeactivated(mx)) {
      const onBoard = new Map(board && store.get(board).map((item) => [item.file, item]));
      const remaining = items.flatMap((item) => {
        const live = onBoard.get(item.file);
        return live ? [live] : !wasStaged.has(item.file) ? [item] : [];
      });
      const files = new Set(remaining.map(({ file }) => file));
      const donation =
        adopted && fragment && files.size && reply
          ? () => {
              if (!sameAccount() || !mayRecover()) return undefined;
              const selected = store.get(reply.atom);
              if (recovery.replyTaken) return selected === undefined ? reply.value : undefined;
              // A reply left on a live source still belongs to that composer.
              if (
                selected === reply.value &&
                !Array.from(
                  roomIdToReplyDraftAtomFamily.getParams(),
                  roomIdToReplyDraftAtomFamily
                ).includes(reply.atom)
              )
                return reply.value;
              return undefined;
            }
          : undefined;
      if (
        adopted &&
        board &&
        remaining.every(({ file }) => onBoard.has(file)) &&
        store.get(
          composerOfferAtom(key, [], resolveCanonicalThreadRootId, {
            board,
            files,
            voice: draft?.externalVoice,
            reply,
          })
        ) === 'empty' &&
        (!fragment || !readStoredMsgDraft(key).length)
      ) {
        if (fragment) {
          if (donation?.()) parkedUploadReplies.set(fragment, donation);
          publishAdoptedCaption(store, key, board, remaining, fragment);
        }
        return;
      }
      if (files.size) {
        source.origin.release(roomId, [...files]);
        store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item: remaining });
        const parked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
        if (fragment && donation?.() && !store.get(parked).length) {
          parkedUploadReplies.set(fragment, donation);
          store.set(parked, fragment);
          return;
        }
      }
    }
    if (fragment) {
      const blocked = adopted || destination?.confirmed || items.length > 0;
      restoreTextToDraft(store, blocked ? getBlockedCaptionDraftKey(key) : key, fragment);
    }
  };
  const names = fragment && getRoomInputPasteMarkerFileNames(fragment);
  // Only prepared, undelivered pastes with a surviving marker may be kept.
  const pastes = items.flatMap(({ metadata, originalFile, prepError }) => {
    const name = metadata.mindroomPasteAttachment?.fileName;
    return name && names?.has(name) && !prepError && originalFile instanceof Blob
      ? [{ name, originalFile }]
      : [];
  });
  if (!pastes.length) publish();
  else {
    const userId = mx.getUserId() ?? '';
    const write = { key, files: items.map(({ file }) => file) };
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
    void movePastes().finally(() =>
      store.set(pendingUploadRecoveryWritesAtom, (writes) =>
        writes.filter((entry) => entry !== write)
      )
    );
  }
  return { caption, moved };
};
