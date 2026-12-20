import { atom, type createStore, type Getter } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import type { TUploadContent } from '../matrix/matrix';
import { composerStateKey, type ConversationDraftView } from '../navigation/conversationView';
import { liveCaptureAtom } from './capture/liveCapture';
import { pendingUploadSendsAtom, type PendingUploadSend } from './pendingUploadSend';
import { roomUploadAtomFamily, targetsUploadDraft } from './roomInputAttachmentState';
import {
  appThreadDraftsAtom,
  composerReplyDraftAtom,
  composerUploadItemsAtom,
  getBlockedCaptionDraftKey,
  getRoomInputDraftKey,
  parkedUploadAtomFamily,
  parseDraftKey,
  pendingVoiceSendDraftAtom,
  readBlockedCaption,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  threadViewVoiceComposersAtom,
  voiceComposerKey,
  voiceDraftRestoresAtom,
  type RecoverableReply,
  type ReplySelection,
  type StagedList,
  type UploadOffer,
} from './roomInputDrafts';

type JotaiStore = ReturnType<typeof createStore>;

export const uploadItemsForDraft = (get: Getter, board: StagedList, key: string | undefined) =>
  get(board.rows).flatMap(({ item, key: target }) =>
    targetsUploadDraft(target, key) ? [item] : []
  );

export const parkUploadDraft = (
  store: JotaiStore,
  { key, items, fragment, reply }: UploadOffer & { key: string }
) => {
  const parked = parkedUploadAtomFamily(key);
  const previous = store.get(parked);
  const earlierCaption = readBlockedCaption(store, key);
  const merged = !earlierCaption.length
    ? fragment
    : !fragment.length
      ? earlierCaption
      : [...earlierCaption, ...fragment];
  const nextItems =
    previous && items.length ? [...previous.items, ...items] : (previous?.items ?? items);
  const nextReply = !earlierCaption.length
    ? fragment.length
      ? reply
      : undefined
    : !fragment.length && previous?.fragment === earlierCaption
      ? previous.reply
      : undefined;
  if (nextItems.length || nextReply)
    store.set(parked, { items: nextItems, fragment: merged, reply: nextReply });
  else if (previous) store.set(parked, undefined);
  if (fragment.length)
    store.set(roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key)), merged);
};

// Reading a retired slot by key would recreate it in the atom family.
const isRetiredReplySlot = (roomId: string, reply: RecoverableReply): boolean => {
  const sourceKey = composerStateKey(roomId, reply.view);
  return (
    ![...roomIdToReplyDraftAtomFamily.getParams()].includes(sourceKey) ||
    roomIdToReplyDraftAtomFamily(sourceKey) !== reply.atom
  );
};

/** Bind the cards before publishing their shared caption. */
export const adoptUploadDraft = (
  store: JotaiStore,
  board: StagedList,
  { key, items, fragment, reply }: UploadOffer & { key: string },
  view: ConversationDraftView
): void => {
  items.forEach((item) => {
    if (item.prepError) store.set(roomUploadAtomFamily(item.file), { error: item.prepError });
  });
  if (items.length) store.set(board, { type: 'ADOPT', items, key, caption: fragment.length > 0 });
  if (!fragment.length) return;
  const [, roomId] = parseDraftKey(key);
  if (
    typeof roomId === 'string' &&
    reply &&
    (reply.taken || (store.get(reply.atom) === reply.value && isRetiredReplySlot(roomId, reply)))
  ) {
    // A reply left on a live source still belongs to that composer.
    store.set(composerReplyDraftAtom(roomId, view), (current) => current ?? reply.value);
  }
  store.set(roomIdToMsgDraftAtomFamily(key), fragment);
};

export const registeredBoardView = (get: Getter, key: string, board: StagedList) => {
  const [, roomId, threadId] = parseDraftKey(key);
  if (typeof roomId !== 'string' || typeof threadId !== 'string' || !threadId) return undefined;
  const owner = voiceComposerKey({ roomId, threadId, threadView: true });
  const app = get(appThreadDraftsAtom).get(owner);
  return (
    get(threadViewVoiceComposersAtom).find((entry) => entry.key === owner && entry.board === board)
      ?.view ?? (app?.board === board ? app.view : undefined)
  );
};

/**
 * A destination's composers (including drafts left offscreen) against an offered draft.
 * A returning send may exclude its own claim, but not a different pending submission.
 * An adopter checks the destination without counting the parked batch it is trying to take.
 */
export const composerOfferAtom = (
  key: [string, string, string?] | string,
  offer: Descendant[],
  confirm: (room: Room, threadId?: string) => string | undefined, // a parked echo root, confirmed
  ignore?: {
    pending?: PendingUploadSend;
    board?: StagedList;
    files?: ReadonlySet<TUploadContent>;
    voice?: TUploadContent;
    reply?: ReplySelection;
  },
  adoptingView?: ConversationDraftView
) =>
  atom((get): 'empty' | 'offered' | 'busy' => {
    const [userId, roomId, threadId] = typeof key === 'string' ? parseDraftKey(key) : key;
    if (
      typeof userId !== 'string' ||
      typeof roomId !== 'string' ||
      (threadId !== undefined && typeof threadId !== 'string')
    )
      return 'busy';
    const draftKey = typeof key === 'string' ? key : getRoomInputDraftKey(...key);
    const owner = voiceComposerKey({ roomId, threadId, threadView: threadId !== undefined });
    const registered = threadId
      ? get(threadViewVoiceComposersAtom).filter((c) => c.key === owner)
      : [];
    const app = threadId ? get(appThreadDraftsAtom).get(owner) : undefined;
    const board = ignore?.board;
    const boardView = board && registeredBoardView(get, draftKey, board);
    if (board && boardView === undefined) return 'busy';
    // Only a return that can bind the caption to surviving files is independent of other boards.
    const returningBoard = adoptingView === undefined && ignore?.files?.size ? board : undefined;
    const draftViews: (ConversationDraftView | undefined)[] = threadId
      ? registered.map(({ view }) => view)
      : [undefined];
    if (app && !draftViews.includes(app.view)) draftViews.push(app.view);
    if (adoptingView !== undefined && !draftViews.includes(adoptingView))
      draftViews.push(adoptingView);
    const recording = get(pendingVoiceSendDraftAtom);
    const voice = recording?.file === ignore?.voice ? undefined : recording?.context;
    const parked = voice && { ...voice, threadId: confirm(voice.room, voice.threadId) };
    const pendingUpload = get(pendingUploadSendsAtom).get(draftKey);
    const busy =
      (adoptingView === undefined &&
        threadId !== undefined &&
        (get(parkedUploadAtomFamily(draftKey))?.items.length ?? 0) > 0) ||
      (adoptingView !== undefined &&
        (get(liveCaptureAtom) !== undefined ||
          (registered.some(({ view }) => view === adoptingView) &&
            get(voiceDraftRestoresAtom).get(userId) !== null))) ||
      (!!parked && voiceComposerKey(parked) === owner) ||
      (!!pendingUpload && pendingUpload !== ignore?.pending) ||
      (returningBoard ? [boardView] : draftViews).some((v) => {
        const items = returningBoard ?? composerUploadItemsAtom(roomId, v);
        const replyAtom = composerReplyDraftAtom(roomId, v);
        const reply = get(replyAtom);
        const ownReply =
          items === board && replyAtom === ignore?.reply?.atom && reply === ignore.reply.value;
        return (
          uploadItemsForDraft(get, items, threadId === undefined ? undefined : draftKey).some(
            (item) => items !== board || !ignore?.files?.has(item.file)
          ) ||
          get(items.pendingStaging) ||
          (reply && !ownReply)
        );
      });
    const draft = get(roomIdToMsgDraftAtomFamily(draftKey));
    if (busy || draft.length === 0) return busy ? 'busy' : 'empty';
    return adoptingView === undefined && JSON.stringify(draft) === JSON.stringify(offer)
      ? 'offered'
      : 'busy';
  });
