/**
 * Composer state per room and thread: the unsent message (kept in localStorage per account, the
 * text of its large pastes in IndexedDB), the message being replied to (kept there too), staged
 * attachments (only their names are kept), and a voice message whose send failed.
 */
import {
  atom,
  type Atom,
  type createStore,
  type Getter,
  type PrimitiveAtom,
  type WritableAtom,
} from 'jotai';
import {
  hasPendingUploadWork,
  pendingUploadSendsAtom,
  type PendingUploadSend,
} from './pendingUploadSend';
import {
  roomUploadAtomFamily,
  targetsUploadDraft,
  updateClaimedItem,
} from './roomInputAttachmentAccess';
import { atomFamily } from 'jotai-family';
import type { Descendant } from 'slate';
import type { IEventRelation, MatrixClient, Room } from 'matrix-js-sdk';
import type { TUploadContent } from '../matrix/matrix';
import { isRecord } from '../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  getStorageKeysSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { UploadStatus, type TUploadItem } from '../matrix/state/upload';
import { isEncryptedRoomOf } from '../matrix/client/encryptedRoomTextOffDisk';
import {
  getActiveSession,
  listSessions,
  subscribeToSessionStore,
} from '../matrix/session/sessions';
import { clearKeptPastes } from './keptPastes';
import { abortAllMediaCompressions } from './mediaCompressionJobs';
import {
  captureDiscardsInFlightAtom,
  endLiveCapturesOfAccount,
  liveCaptureAtom,
} from './capture/liveCapture';
import {
  composerFileView,
  composerStateKey,
  type ConversationDraftView,
} from '../navigation/conversationView';
import type { MidTurnMode } from '../preferences/midTurnModes';
import type { DictationSession } from './dictation/dictationSession';
import type { ThreadForkRef } from '../event-store/threads/threadFork';

export { roomUploadAtomFamily } from './roomInputAttachmentAccess';
export type { TUploadItem } from '../matrix/state/upload';

export type IReplyDraft = {
  userId: string;
  eventId: string;
  body: string;
  formattedBody?: string;
  relation?: IEventRelation;
  /** Text shown in the reply bar instead of `body`. */
  previewText?: string;
};

/** Where a voice message goes: the composer its Send was pressed in, read at that moment. */
export type PendingVoiceSendContext = {
  /** The account that recorded it; another account never sends it. */
  ownerSessionId: string;
  roomId: string;
  room: Room;
  threadId: string | undefined;
  replyDraft: IReplyDraft | undefined;
  threadingEnabled: boolean;
  signalBridgedRoom: boolean;
  /**
   * Sent from a thread's own view (room/ThreadView.tsx), not from the room's page: after a failed
   * send it comes back in a view of that thread, or on the room's page while it shows that thread.
   */
  threadView?: boolean;
  /** The mid-turn mode picked when this send started, kept for a retry. */
  midTurnMode?: MidTurnMode;
};

export type PendingVoiceSendInFlight = {
  token: string;
  startedAt: number;
};

/** A recovered recording or a voice message kept for retry. */
export type PendingVoiceSendDraft = {
  recordingId?: string;
  recovered?: boolean;
  file: File;
  duration: number;
  waveform?: number[];
  context: PendingVoiceSendContext;
  errorMessage?: string;
  inFlight?: PendingVoiceSendInFlight;
};

type JotaiStore = ReturnType<typeof createStore>;

// Unsent messages.

const DRAFT_STORAGE_PREFIX = 'roomInputDraft:';

/** The key of a composer draft: one per account, room, and thread. */
export const getRoomInputDraftKey = (userId: string, roomId: string, threadId?: string): string =>
  JSON.stringify(threadId === undefined ? [userId, roomId] : [userId, roomId, threadId]);

/** The key of Home's ask field draft: one per account, whichever room it is to go to. */
export const getHomeAskDraftKey = (userId: string): string => JSON.stringify([userId]);

/** Draft scope for the app-wide All threads composer, which has no space ID. */
export const ALL_THREADS_SCOPE_KEY = 'all-threads';

/** The key of an All threads composer draft: one per account and scope. */
export const getSpaceThreadsDraftKey = (userId: string, scopeKey: string): string =>
  JSON.stringify([userId, null, 'space-threads', scopeKey]);

export const parseSpaceThreadsDraftKey = (draftKey: string): string | undefined => {
  const parsed = parseDraftKey(draftKey);
  return parsed.length === 4 &&
    typeof parsed[0] === 'string' &&
    parsed[1] === null &&
    parsed[2] === 'space-threads' &&
    typeof parsed[3] === 'string'
    ? parsed[3]
    : undefined;
};

const isSpaceThreadsDraftKey = (draftKey: string): boolean =>
  parseSpaceThreadsDraftKey(draftKey) !== undefined;

/** Where Home's ask draft goes: the agent and the room, null for a direct chat yet to start. */
export type HomeAskDestination = {
  agentId: string;
  roomId: string | null;
  /** The room was chosen as the agent's direct chat: the question goes only while it is one. */
  isDirect?: boolean;
};

/** The account, room and thread a draft key names. */
const parseDraftKey = (draftKey: string): unknown[] => {
  try {
    const parsed: unknown = JSON.parse(draftKey);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const getDraftUserId = (draftKey: string): string | undefined => {
  const [userId] = parseDraftKey(draftKey);
  return typeof userId === 'string' ? userId : undefined;
};

const isTextNode = (node: Record<string, unknown>): boolean =>
  typeof node.text === 'string' && !('children' in node);

const isDescendant = (node: unknown): boolean => {
  if (!isRecord(node)) return false;
  if (isTextNode(node)) return true;
  return (
    Array.isArray(node.children) && node.children.length > 0 && node.children.every(isDescendant)
  );
};

const isElement = (node: unknown): boolean =>
  isRecord(node) && !isTextNode(node) && isDescendant(node);

const asDraft = (stored: unknown): Descendant[] =>
  Array.isArray(stored) && stored.every(isElement) ? (stored as Descendant[]) : [];

const isHomeAskDestination = (value: unknown): value is HomeAskDestination =>
  isRecord(value) &&
  typeof value.agentId === 'string' &&
  (value.roomId === null || typeof value.roomId === 'string') &&
  (value.isDirect === undefined || typeof value.isDirect === 'boolean');

/** A staged composer draft paired with where it goes (Home Ask or Space All threads). */
type DraftEntry<TDestination> = { draft: Descendant[]; destination: TDestination | undefined };

const sameDestination = (a?: HomeAskDestination, b?: HomeAskDestination): boolean =>
  a?.agentId === b?.agentId && a?.roomId === b?.roomId && !!a?.isDirect === !!b?.isDirect;

// Clearing an account's drafts revokes the atoms it created: a component still holding one
// can keep editing in memory but no longer writes to storage.
const draftGenerations = new Map<string, number>();
const getDraftGeneration = (userId: string | undefined) =>
  userId === undefined ? 0 : (draftGenerations.get(userId) ?? 0);

export const captureDraftGeneration = (userId: string): (() => boolean) => {
  const generation = getDraftGeneration(userId);
  return () => generation === getDraftGeneration(userId);
};

/**
 * A staged draft and where it goes, read from storage in one snapshot and stored in one entry,
 * written at once. A write from another tab so never leaves this tab's text with that tab's room,
 * neither as a tab first reads the draft nor after.
 */
const createDraftEntryAtom = <TDestination>(
  userId: string | undefined,
  draftKey: string,
  isDestination: (value: unknown) => value is TDestination
): WritableAtom<DraftEntry<TDestination>, [Partial<DraftEntry<TDestination>>], void> => {
  const storageKey = `${DRAFT_STORAGE_PREFIX}${draftKey}`;
  const generation = getDraftGeneration(userId);
  const valueAtom = atom<DraftEntry<TDestination> | undefined>(undefined);
  const readEntry = (): DraftEntry<TDestination> => {
    const stored = readStoredJson(storageKey);
    if (!isRecord(stored)) return { draft: [], destination: undefined };
    return {
      draft: asDraft(stored.draft),
      destination: isDestination(stored.destination) ? stored.destination : undefined,
    };
  };
  const entryAtom: WritableAtom<
    DraftEntry<TDestination>,
    [Partial<DraftEntry<TDestination>>],
    void
  > = atom(
    (get) => get(valueAtom) ?? readEntry(),
    (get, set, change) => {
      const entry = { ...get(entryAtom), ...change };
      set(valueAtom, entry);
      if (getDraftGeneration(userId) !== generation) return;
      const storage = getSafeLocalStorage();
      const keepEntry =
        entry.draft.length > 0 || (entry.destination !== undefined && hasKeptFiles(draftKey));
      if (keepEntry) setStorageItemSafe(storage, storageKey, JSON.stringify(entry));
      // An emptied draft leaves no entry. Where an empty draft goes is kept in memory alone.
      else if (change.draft !== undefined || Object.keys(change).length === 0) {
        removeStorageItemSafe(storage, storageKey);
      }
    }
  );
  return entryAtom;
};

const homeAskEntryAtomFamily = atomFamily((userId: string) =>
  createDraftEntryAtom(userId, getHomeAskDraftKey(userId), isHomeAskDestination)
);

const spaceThreadsEntryAtomFamily = atomFamily((draftKey: string) =>
  createDraftEntryAtom(
    getDraftUserId(draftKey),
    draftKey,
    (value): value is string => typeof value === 'string'
  )
);

// Latest in-memory draft written in this store per key, kept separate from
// `roomIdToMsgDraftAtomFamily` so read-only observers (such as sidebar draft marks) never prime an
// unopened room's draft atom cache with an empty storage read before the composer opens.
const writtenMsgDraftAtomFamily = atomFamily((_draftKey: string) =>
  atom<Descendant[] | undefined>(undefined)
);

const refreshBlockedCaption = Symbol();
type MsgDraftUpdate = Descendant[] | typeof refreshBlockedCaption;

// Only the blocked offer is consumed across tabs. Keep the local object while its stored value
// matches, so an exact in-memory caption can still carry its reply.
const createBlockedCaptionAtom = (
  storageKey: string,
  currentGeneration: () => boolean
): WritableAtom<Descendant[], [MsgDraftUpdate], void> => {
  const cached = atom<{ draft: Descendant[]; raw?: string | null }>();
  const read = () => {
    try {
      const raw = getSafeLocalStorage()?.getItem(storageKey);
      if (raw !== undefined) return { raw, draft: raw === null ? [] : asDraft(JSON.parse(raw)) };
    } catch {
      // A failed read does not prove another tab consumed the offer.
    }
    return undefined;
  };
  return atom(
    (get) => (get(cached) ?? read())?.draft ?? [],
    (get, set, update) => {
      if (update === refreshBlockedCaption) {
        const previous = get(cached);
        if (previous && previous.raw === undefined) return; // An unsaved local offer.
        const stored = read();
        if (stored && stored.raw !== previous?.raw) set(cached, stored);
        return;
      }
      const raw = update.length ? JSON.stringify(update) : null;
      const storage = getSafeLocalStorage();
      const saved =
        currentGeneration() &&
        (raw === null
          ? removeStorageItemSafe(storage, storageKey)
          : setStorageItemSafe(storage, storageKey, raw));
      set(cached, { draft: update, raw: saved ? raw : undefined });
    }
  );
};

const createMsgDraftAtom = (
  draftKey: string
): WritableAtom<Descendant[], [MsgDraftUpdate], void> => {
  const storageKey = `${DRAFT_STORAGE_PREFIX}${draftKey}`;
  const userId = getDraftUserId(draftKey);
  const generation = getDraftGeneration(userId);
  const [, roomId, kind] = parseDraftKey(draftKey);
  if (roomId === null && kind === 'blocked-caption')
    return createBlockedCaptionAtom(storageKey, () => getDraftGeneration(userId) === generation);
  const entryAtom:
    WritableAtom<{ draft: Descendant[] }, [{ draft: Descendant[] }], void> | undefined =
    userId !== undefined && draftKey === getHomeAskDraftKey(userId)
      ? homeAskEntryAtomFamily(userId)
      : isSpaceThreadsDraftKey(draftKey)
        ? spaceThreadsEntryAtomFamily(draftKey)
        : undefined;
  if (entryAtom) {
    return atom(
      (get) => get(entryAtom).draft,
      (_get, set, draft) => {
        if (draft !== refreshBlockedCaption) set(entryAtom, { draft });
      }
    );
  }
  const valueAtom = atom<Descendant[] | undefined>(undefined);
  const writtenAtom = writtenMsgDraftAtomFamily(draftKey);

  return atom<Descendant[], [MsgDraftUpdate], void>(
    (get) => get(valueAtom) ?? asDraft(readStoredJson(storageKey)),
    (get, set, draft) => {
      if (draft === refreshBlockedCaption) return;
      if (!draft.length) {
        const holder = captionBoardAtomFamily(draftKey);
        const board = get(holder);
        if (board) {
          set(holder, undefined);
          set(board, { type: 'CLEAR_CAPTION', key: draftKey });
        }
      }
      set(valueAtom, draft);
      set(writtenAtom, draft);
      if (getDraftGeneration(userId) !== generation) return;
      const storage = getSafeLocalStorage();
      if (draft.length === 0) {
        removeStorageItemSafe(storage, storageKey);
        return;
      }
      setStorageItemSafe(storage, storageKey, JSON.stringify(draft));
    }
  );
};

/** The unsent message of a composer, keyed by `getRoomInputDraftKey`. */
export const roomIdToMsgDraftAtomFamily = atomFamily(createMsgDraftAtom);

/** A failed batch caption blocked by another draft, under the same account and cleanup. */
export const getBlockedCaptionDraftKey = (draftKey: string): string =>
  JSON.stringify([getDraftUserId(draftKey), null, 'blocked-caption', draftKey]);

export const readBlockedCaption = (store: JotaiStore, draftKey: string): Descendant[] => {
  const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(draftKey));
  store.set(blocked, refreshBlockedCaption);
  return store.get(blocked);
};

/**
 * In-memory draft updates written in the current store (`undefined` until this store writes the
 * key), so sidebar observers can react to live edits without touching `roomIdToMsgDraftAtomFamily`.
 */
export const roomIdToWrittenMsgDraftAtomFamily = writtenMsgDraftAtomFamily;

/** Storage key for the persisted composer draft under `draftKey`. */
export const getMsgDraftStorageKey = (draftKey: string): string =>
  `${DRAFT_STORAGE_PREFIX}${draftKey}`;

/** Reads the persisted draft under `draftKey` directly from storage without creating its atom. */
export const readStoredMsgDraft = (draftKey: string): Descendant[] =>
  asDraft(readStoredJson(getMsgDraftStorageKey(draftKey)));

/** Whether a draft is kept under `draftKey`, read without creating its atom. */
export const hasKeptDraft = (draftKey: string): boolean =>
  getStorageItemSafe(getSafeLocalStorage(), `${DRAFT_STORAGE_PREFIX}${draftKey}`) !== null;

/**
 * The agent and room an account's Home ask draft goes to, also after Home has gone: the one stored
 * with the text a reload finds, then the one Home shows. A change is stored with the text in the
 * draft's entry; set to what it is, it writes nothing, so a page that only shows a stored draft
 * never replaces a newer one of another tab.
 */
const createDestinationAtom = <TDestination>(
  entryAtom: WritableAtom<DraftEntry<TDestination>, [Partial<DraftEntry<TDestination>>], void>,
  same: (a: TDestination | undefined, b: TDestination | undefined) => boolean = Object.is
) =>
  atom(
    (get) => get(entryAtom).destination,
    (get, set, destination: TDestination | undefined) => {
      if (!same(get(entryAtom).destination, destination)) set(entryAtom, { destination });
    }
  );

export const homeAskDestinationAtomFamily = atomFamily((userId: string) =>
  createDestinationAtom(homeAskEntryAtomFamily(userId), sameDestination)
);

/** The target room ID paired with a space's All threads draft (`getSpaceThreadsDraftKey`). */
export const spaceThreadsDestinationAtomFamily = atomFamily((draftKey: string) =>
  createDestinationAtom(spaceThreadsEntryAtomFamily(draftKey))
);

/** Text or files associated with the draft destination, independent of any detached send. */
export const spaceThreadsHasContentDraftAtom = (draftKey: string) => {
  const entryAtom = spaceThreadsEntryAtomFamily(draftKey);
  return atom(
    (get) =>
      get(entryAtom).draft.length > 0 ||
      get(roomIdToUploadItemsAtomFamily(draftKey)).length > 0 ||
      hasKeptFiles(draftKey)
  );
};

/** Whether a space's All threads composer holds text, attachments, or a detached dictation send. */
export const spaceThreadsHasDraftAtom = (draftKey: string) => {
  const contentDraft = spaceThreadsHasContentDraftAtom(draftKey);
  return atom((get) => get(contentDraft) || get(detachedDictationSendsAtom).has(draftKey));
};

/**
 * Home's question on its way, per account: being sent, or sent as the message `eventId` that the
 * server has yet to confirm (or that is yet to be deleted), with the agent and room it went to.
 * It outlives Home's page, which can close and open again meanwhile.
 */
export type HomeAskPending = {
  roomId: string;
  agentId: string;
  isDirect: boolean;
} & ({ state: 'sending' } | { state: 'echo'; eventId: string });
export const homeAskPendingAtomFamily = atomFamily((_userId: string) =>
  atom<HomeAskPending | undefined>(undefined)
);

/** Keeps sends tied to the originating session ID, even if its device has changed. */
export const isDraftSessionRetained = (sessionId: string): boolean =>
  listSessions().some((session) => session.sessionId === sessionId);

/**
 * Typed text can return to a retained MXID's shared draft.
 * New transcripts and voice rearming need the sole owner to match the captured session and device.
 */
export const draftRecoveryEligibility = (
  userId: string,
  sessionId?: string,
  deviceId?: string
): 'retained' | 'sole-owner' | undefined => {
  const [owner, alias] = listSessions().filter((session) => session.userId === userId);
  if (!owner) return undefined;
  return !alias && owner.sessionId === sessionId && owner.deviceId === deviceId
    ? 'sole-owner'
    : 'retained';
};

/** Puts text back into the stored draft `draftKey`, after any text typed there since. */
export const restoreTextToDraft = (
  store: JotaiStore,
  draftKey: string,
  fragment: Descendant[]
): void => {
  if (fragment.length === 0) return;
  const draftAtom = roomIdToMsgDraftAtomFamily(draftKey);
  store.set(draftAtom, [...store.get(draftAtom), ...fragment]);
};

/** Moves a thread's draft to another composer's in the room, after the text that one holds. */
export const moveMessageDraft = (
  store: JotaiStore,
  userId: string,
  roomId: string,
  fromThreadId: string | undefined,
  toThreadId?: string
): void => {
  const from = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(userId, roomId, fromThreadId));
  const to = roomIdToMsgDraftAtomFamily(getRoomInputDraftKey(userId, roomId, toThreadId));
  const draft = store.get(from);
  if (draft.length > 0) store.set(to, [...store.get(to), ...draft]);
  store.set(from, []);
};

// What else a reload keeps, per account and room: the message being replied to, and the names of
// the staged files (which cannot be kept themselves).
const REPLY_STORAGE_PREFIX = 'roomInputReply:';
const STAGED_FILES_STORAGE_PREFIX = 'roomInputStagedFiles:';
const STORAGE_PREFIXES = [DRAFT_STORAGE_PREFIX, REPLY_STORAGE_PREFIX, STAGED_FILES_STORAGE_PREFIX];

/**
 * Forgets every unsent message of an account, in storage and in memory, with the reply targets,
 * staged file names and paste texts it kept.
 */
const dropAccountEntries = (
  family: { setShouldRemove: (test: ((createdAt: number, key: string) => boolean) | null) => void },
  userId: string
) => {
  family.setShouldRemove((_createdAt, draftKey) => getDraftUserId(draftKey) === userId);
  family.setShouldRemove(null);
};

export const clearRoomInputDrafts = (userId: string): void => {
  draftGenerations.set(userId, getDraftGeneration(userId) + 1);
  clearKeptPastes(userId).catch(() => undefined);
  dropAccountEntries(roomIdToMsgDraftAtomFamily, userId);
  dropAccountEntries(writtenMsgDraftAtomFamily, userId);
  dropAccountEntries(parkedUploadAtomFamily, userId);
  dropAccountEntries(captionBoardAtomFamily, userId);
  homeAskEntryAtomFamily.remove(userId);
  homeAskDestinationAtomFamily.remove(userId);
  homeAskPendingAtomFamily.remove(userId);
  dropAccountEntries(spaceThreadsEntryAtomFamily, userId);
  dropAccountEntries(spaceThreadsDestinationAtomFamily, userId);

  const storage = getSafeLocalStorage();
  getStorageKeysSafe(storage).forEach((storageKey) => {
    const prefix = STORAGE_PREFIXES.find((candidate) => storageKey.startsWith(candidate));
    if (prefix === undefined) return;
    if (getDraftUserId(storageKey.slice(prefix.length)) !== userId) return;
    removeStorageItemSafe(storage, storageKey);
  });
};

const roomStorageKey = (prefix: string, userId: string, roomId: string): string =>
  `${prefix}${getRoomInputDraftKey(userId, roomId)}`;

const readStoredJson = (storageKey: string): unknown => {
  const raw = getStorageItemSafe(getSafeLocalStorage(), storageKey);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

/** Stores `value` as JSON, or removes the entry for undefined. */
const writeStoredJson = (storageKey: string, value: unknown): void => {
  const storage = getSafeLocalStorage();
  if (value === undefined) removeStorageItemSafe(storage, storageKey);
  else setStorageItemSafe(storage, storageKey, JSON.stringify(value));
};

// Replies.

/** The message the composer replies to, keyed like the message draft or by room ID. */
export const roomIdToReplyDraftAtomFamily = atomFamily((_key: string) =>
  atom<IReplyDraft | undefined>(undefined)
);

/** The reply of the composer in `roomId` of the conversation view `view`, none for the room page. */
export const composerReplyDraftAtom = (roomId: string, view: ConversationDraftView | undefined) =>
  roomIdToReplyDraftAtomFamily(composerStateKey(roomId, view));

export const forgetConversationReply = (roomId: string, view: ConversationDraftView): void =>
  roomIdToReplyDraftAtomFamily.remove(composerStateKey(roomId, view));

export type ReplySelection = {
  atom: ReturnType<typeof composerReplyDraftAtom>;
  value: IReplyDraft;
};

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

const isReplyDraft = (value: unknown): value is IReplyDraft =>
  isRecord(value) &&
  typeof value.userId === 'string' &&
  typeof value.eventId === 'string' &&
  typeof value.body === 'string' &&
  isOptionalString(value.formattedBody) &&
  isOptionalString(value.previewText) &&
  (value.relation === undefined || isRecord(value.relation));

/**
 * A reply target as it goes to disk. In an encrypted room it names the message only, without the
 * text read out of it (P2-e2ee-F011); the reply bar reads that again from the message.
 */
export const replyDraftAtRest = (
  userId: string,
  roomId: string,
  draft: IReplyDraft | undefined
): IReplyDraft | undefined =>
  draft && isEncryptedRoomOf(userId, roomId)
    ? { userId: draft.userId, eventId: draft.eventId, body: '', relation: draft.relation }
    : draft;

/** Keeps the reply target of an account's composer in a room for the next page, or forgets it. */
export const keepReplyDraft = (
  userId: string,
  roomId: string,
  draft: IReplyDraft | undefined
): void =>
  writeStoredJson(
    roomStorageKey(REPLY_STORAGE_PREFIX, userId, roomId),
    replyDraftAtRest(userId, roomId, draft)
  );

/** Deletes the text an older version kept with the reply targets of the account's encrypted rooms. */
export const forgetEncryptedReplyText = (userId: string): void => {
  getStorageKeysSafe(getSafeLocalStorage()).forEach((storageKey) => {
    if (!storageKey.startsWith(REPLY_STORAGE_PREFIX)) return;
    const [owner, roomId] = parseDraftKey(storageKey.slice(REPLY_STORAGE_PREFIX.length));
    if (owner !== userId || typeof roomId !== 'string') return;
    const kept = readStoredJson(storageKey);
    if (!isReplyDraft(kept) || !isEncryptedRoomOf(userId, roomId)) return;
    if (!kept.body && kept.formattedBody === undefined && kept.previewText === undefined) return;
    writeStoredJson(storageKey, replyDraftAtRest(userId, roomId, kept));
  });
};

/**
 * Gives a room's composer back the reply target it had before a reload, unless it has one: the
 * reply bar comes back with the text.
 */
export const restoreKeptReplyDraft = (store: JotaiStore, userId: string, roomId: string): void => {
  const replyAtom = roomIdToReplyDraftAtomFamily(roomId);
  if (store.get(replyAtom) !== undefined) return;
  const kept = readStoredJson(roomStorageKey(REPLY_STORAGE_PREFIX, userId, roomId));
  if (isReplyDraft(kept)) store.set(replyAtom, kept);
};

// Attachments.

// The board keeps target affinity through card edits and replacements, without indexing files
// by thread. Ordinary picked files stay unscoped; a caption binds only its own companions.
// A null key belongs to the unthreaded room draft. An absent key is unrestricted.
type UploadRow = { item: TUploadItem; key?: string | null; caption?: boolean };
type TUploadListAction =
  | {
      type: 'PUT';
      item: TUploadItem | TUploadItem[];
      key?: string;
      pasteKey?: string | null;
      from?: Atom<UploadRow[]>;
      accepted?: TUploadContent[];
    }
  | { type: 'ADOPT'; items: TUploadItem[]; key: string; caption: boolean }
  | { type: 'CLEAR_CAPTION'; key: string }
  | { type: 'WITHDRAW' | 'DETACH'; files: readonly TUploadContent[] }
  | { type: 'REPLACE'; item: TUploadItem; replacement: TUploadItem }
  | { type: 'RESET' };

const toItems = (item: TUploadItem | TUploadItem[]): TUploadItem[] =>
  Array.isArray(item) ? item : [item];

export type StagedList = WritableAtom<TUploadItem[], [TUploadListAction], void> & {
  rows: Atom<UploadRow[]>;
  pendingStaging: PrimitiveAtom<number>;
};

/** Only an adopted caption with surviving companions holds a board. */
export const captionBoardAtomFamily = atomFamily((_key: string) =>
  atom<StagedList | undefined>(undefined)
);

const createUploadListAtom = (): StagedList => {
  const rows = atom<UploadRow[]>([]);
  const list: WritableAtom<TUploadItem[], [TUploadListAction], void> = atom(
    (get) => get(rows).map(({ item }) => item),
    (get, set, action) => {
      const current = get(rows);
      if (action.type === 'PUT') {
        const from = action.from && get(action.from);
        const added = toItems(action.item).flatMap((item): UploadRow[] => {
          const source = from?.find((row) => row.item === item);
          if (
            (from && !source) ||
            current.some((row) => (from ? row.item.file === item.file : row.item === item))
          )
            return [];
          return [
            {
              item,
              // An explicit draft key follows its file; an ordinary paste belongs to the receiving composer.
              key:
                source?.key ??
                action.key ??
                (action.pasteKey !== undefined && item.metadata.mindroomPasteAttachment
                  ? action.pasteKey
                  : undefined),
            },
          ];
        });
        if (added.length) set(rows, [...current, ...added]);
        action.accepted?.push(...added.map(({ item }) => item.file));
        return;
      }
      if (action.type === 'ADOPT') {
        const { key, caption } = action;
        const byFile = new Map(action.items.map((item) => [item.file, item]));
        const next = current.map((row) => {
          if (!byFile.delete(row.item.file)) return row;
          return { ...row, key, caption: caption || row.caption };
        });
        set(rows, [...next, ...[...byFile.values()].map((item) => ({ item, key, caption }))]);
        if (caption && action.items.length) set(captionBoardAtomFamily(key), board);
        return;
      }
      if (action.type === 'CLEAR_CAPTION') {
        set(
          rows,
          current.map((row) =>
            row.key === action.key && row.caption ? { ...row, caption: false } : row
          )
        );
        return;
      }
      if (action.type === 'REPLACE') {
        set(
          rows,
          current.map((row) =>
            row.item === action.item ? { ...row, item: action.replacement } : row
          )
        );
        updateClaimedItem(action.item.file, action.replacement);
        return;
      }
      const files = action.type === 'RESET' ? current.map(({ item }) => item.file) : action.files;
      const removed = new Set(files);
      const next = current.filter(({ item }) => !removed.has(item.file));
      if (next.length !== current.length) {
        set(rows, next);
        current.forEach(({ item, key, caption }) => {
          if (!caption || !key || !removed.has(item.file)) return;
          const holder = captionBoardAtomFamily(key);
          if (get(holder) === board && !next.some((row) => row.key === key && row.caption))
            set(holder, undefined);
        });
      }
      // A board transfer or teardown does not withdraw an in-flight delivery.
      if (action.type === 'WITHDRAW') files.forEach((file) => updateClaimedItem(file, 'withdraw'));
    }
  );
  // Inline preparation has no list entry yet, but belongs to the same draft and lifetime.
  const board = Object.assign(list, { rows, pendingStaging: atom(0) });
  return board;
};

/** Files staged in a room's composer, in the order they were added. */
export const roomIdToUploadItemsAtomFamily = atomFamily((_roomId: string) =>
  createUploadListAtom()
);

/** The files staged in the composer in `roomId` of the conversation view `view`. */
export const composerUploadItemsAtom = (roomId: string, view: ConversationDraftView | undefined) =>
  roomIdToUploadItemsAtomFamily(composerStateKey(roomId, composerFileView(view)));

export const uploadItemsForDraft = (get: Getter, board: StagedList, key: string | undefined) =>
  get(board.rows).flatMap(({ item, key: target }) =>
    targetsUploadDraft(target, key) ? [item] : []
  );

export type RecoverableReply = ReplySelection & { view?: ConversationDraftView; taken?: true };

type UploadOffer = {
  items: TUploadItem[];
  fragment: Descendant[];
  reply?: RecoverableReply;
};

export const parkedUploadAtomFamily = atomFamily((_key: string) =>
  atom<UploadOffer | undefined>(undefined)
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

/** Discards a staged file, invalidating any outstanding compression or upload. */
export const discardStagedUpload = (store: JotaiStore, mx: MatrixClient, item: TUploadItem) => {
  if (item.compression?.status === 'compressing') item.compression.cancel();
  const uploadAtom = roomUploadAtomFamily(item.file);
  const upload = store.get(uploadAtom);
  if (upload.status === UploadStatus.Loading) {
    store.set(uploadAtom, { status: UploadStatus.Idle });
    mx.cancelUpload(upload.promise);
  }
  roomUploadAtomFamily.remove(item.file);
};

export const forgetConversationComposerDraft = (
  store: JotaiStore,
  roomId: string,
  view: string
): void => {
  const stateKey = composerStateKey(roomId, view);
  const board = roomIdToUploadItemsAtomFamily(stateKey);
  roomIdToUploadItemsAtomFamily.remove(stateKey);
  forgetConversationReply(roomId, view);
  for (const { key, caption } of store.get(board.rows)) {
    if (!key || !caption) continue;
    const holder = captionBoardAtomFamily(key);
    if (store.get(holder) === board) store.set(holder, undefined);
  }
};

/** Disposes an app thread's board and reply after its pending sends have been notified. */
export const discardAppThreadComposerDraft = (
  mx: MatrixClient,
  store: JotaiStore,
  roomId: string,
  view: string,
  items: readonly TUploadItem[]
): void => {
  store.set(composerReplyDraftAtom(roomId, view), undefined);
  store.set(composerUploadItemsAtom(roomId, view), { type: 'RESET' });
  forgetConversationComposerDraft(store, roomId, view);
  items.forEach((item) => discardStagedUpload(store, mx, item));
};

/**
 * Keeps the names of the files staged under canonical `draftKey`, so the composer after a reload
 * can say which ones it lost; none staged forgets them.
 */
export const keepStagedFileNames = (
  draftKey: string,
  items: TUploadItem[],
  store: JotaiStore
): void => {
  writeStoredJson(
    `${STAGED_FILES_STORAGE_PREFIX}${draftKey}`,
    items.length > 0 ? items.map((item) => item.originalFile.name) : undefined
  );
  if (isSpaceThreadsDraftKey(draftKey)) store.set(spaceThreadsEntryAtomFamily(draftKey), {});
};

/** The names of the files kept under canonical `draftKey` before reload. */
export const readKeptFileNames = (draftKey: string): string[] => {
  const kept = readStoredJson(`${STAGED_FILES_STORAGE_PREFIX}${draftKey}`);
  return Array.isArray(kept) ? kept.filter((name): name is string => typeof name === 'string') : [];
};

const hasKeptFiles = (draftKey: string): boolean => readKeptFileNames(draftKey).length > 0;

// Voice messages.

export const pendingVoiceSendDraftAtom = atom<PendingVoiceSendDraft | undefined>(undefined);

/** True while a recorded voice message waits to be sent with the composer's attachments. */
export const voiceAutoSendPendingAtom = atom(false);

/** A dictation session detached from its composer to finish and send in the background. */
export type DetachedDictationSend = {
  readonly ownerKey: string;
  readonly roomId: string;
  readonly roomName: string;
  readonly status: 'sending' | 'failed';
  /** The recording duration, kept even after transcription resets the session. */
  readonly elapsedMs: number;
  /** False once the Matrix send controller owns the handoff. */
  readonly canCancel?: boolean;
  /** The model-change handoff holds a draft and reply that the capture journal cannot restore. */
  readonly warnBeforeUnload?: true;
  readonly errorMessage?: string;
  readonly session: DictationSession;
  readonly retryAndSend: () => void;
  readonly sendAsVoice: () => void;
  readonly insertPartial: () => void;
  readonly discard: () => Promise<void>;
  readonly abort: () => void;
};

export type DetachedDictationErrorTarget =
  | { kind: 'thread'; roomId: string; threadId: string; threadTitle?: string }
  | { kind: 'fork'; roomId: string; forkFrom: ThreadForkRef; threadTitle?: string }
  | { kind: 'room'; roomId: string }
  | { kind: 'allThreads' }
  | { kind: 'spaceThreads'; spaceId: string; spaceName?: string }
  | { kind: 'home' };

/** Non-blocking shell notice for a detached dictation send problem. */
export type DetachedDictationError = {
  readonly ownerKey: string;
  readonly roomName: string;
  readonly kind: 'failed' | 'noSpeech' | 'modelChangeNotConfirmed';
  readonly target: DetachedDictationErrorTarget;
};

/** App threads recover a dictation separately from SDK views of the same text draft. */
export const appThreadDictationSendKey = (draftKey: string): string => `app-thread:${draftKey}`;

/** In-flight and failed background Finish & Send dictations, keyed by stable composer send key. */
export const detachedDictationSendsAtom = atom<ReadonlyMap<string, DetachedDictationSend>>(
  new Map()
);

/** Shell-level alert for a detached dictation send that failed while the user was elsewhere. */
export const detachedDictationErrorAtom = atom<DetachedDictationError | undefined>(undefined);

/** The composer a recorded voice message belongs to: its room's page or a view of its thread. */
export const voiceComposerKey = ({
  roomId,
  threadId,
  threadView,
}: Pick<PendingVoiceSendContext, 'roomId' | 'threadId' | 'threadView'>): string =>
  threadView ? JSON.stringify([roomId, threadId]) : roomId;

/** The composers of thread views that are mounted, by `voiceComposerKey`, each one entry. */
export const threadViewVoiceComposersAtom = atom<
  readonly { key: string; view: ConversationDraftView; board?: StagedList }[]
>([]);

// Missing means not started or rearmed, and null means settled.
export const voiceDraftRestoresAtom = atom<ReadonlyMap<string, Promise<void> | null>>(new Map());

export type AppThreadDraft = {
  client: MatrixClient;
  view: string;
  board?: StagedList;
  getDraftKey: () => string | undefined;
  mount: () => () => void;
  prune: () => void;
  dispose: () => void;
};

/** App thread draft handles, keyed by room and canonical root, including work left offscreen. */
export const appThreadDraftsAtom = atom<ReadonlyMap<string, AppThreadDraft>>(new Map());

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

// What a reload would lose.

/**
 * Whether a composer holds something that only lives in memory, so a page reload would drop it:
 * a staged file, the message being replied to, or a voice message, recorded or being recorded.
 * Typed text is not one: every change is written to localStorage, and the reloaded composer
 * restores it.
 */
export const composersHoldUnsavedWork = (store: JotaiStore): boolean =>
  hasPendingUploadWork(store) ||
  [...parkedUploadAtomFamily.getParams()].some(
    (key) => store.get(parkedUploadAtomFamily(key))?.items.length
  ) ||
  store.get(liveCaptureAtom) !== undefined ||
  store.get(pendingVoiceSendDraftAtom) !== undefined ||
  store.get(captureDiscardsInFlightAtom) > 0 ||
  store.get(voiceAutoSendPendingAtom) ||
  store.get(detachedDictationSendsAtom).size > 0 ||
  [...roomIdToUploadItemsAtomFamily.getParams()].some((roomId) => {
    const items = roomIdToUploadItemsAtomFamily(roomId);
    return store.get(items).length > 0 || store.get(items.pendingStaging) > 0;
  }) ||
  [...roomIdToReplyDraftAtomFamily.getParams()].some(
    (key) => store.get(roomIdToReplyDraftAtomFamily(key)) !== undefined
  );

// Leaving an account.

const dropEveryEntry = (family: { setShouldRemove: (test: (() => boolean) | null) => void }) => {
  family.setShouldRemove(() => true);
  family.setShouldRemove(null);
};

/**
 * Forgets what an account left in its composers when its session ends: reply targets, staged
 * files, a voice send in progress and Home's question on its way. A room's are keyed by room
 * alone, so the next account to open a room both accounts are in would otherwise show them and
 * send them as its own. Unsent messages stay, since they are kept per account. A recorded voice
 * message waiting for a retry stays too: it names its account and no other one sends it. A voice
 * message still being recorded ends, and so does one whose Send is still on its way: the
 * microphone is released at once, and neither writes anything under the next account.
 */
export const forgetComposerStateOfSession = (store: JotaiStore): void => {
  store.get(appThreadDraftsAtom).forEach((draft) => draft.dispose());
  abortAllMediaCompressions();
  dropEveryEntry(roomIdToReplyDraftAtomFamily);
  dropEveryEntry(roomIdToUploadItemsAtomFamily);
  for (const key of parkedUploadAtomFamily.getParams())
    store.set(parkedUploadAtomFamily(key), undefined);
  for (const key of captionBoardAtomFamily.getParams())
    store.set(captionBoardAtomFamily(key), undefined);
  dropEveryEntry(homeAskPendingAtomFamily);
  store.set(voiceAutoSendPendingAtom, false);
  endLiveCapturesOfAccount(store);
  store.get(pendingUploadSendsAtom).forEach((pending) => pending.finish('dispose'));
  store.get(detachedDictationSendsAtom).forEach((entry) => entry.abort());
  store.set(detachedDictationSendsAtom, new Map());
  store.set(detachedDictationErrorAtom, undefined);
};

// Only logout or another session ends the account's voice work, not a route unmount. Sessions
// are told apart by their id: two can share a Matrix user id on different homeservers.
export const watchComposerAccount = (store: JotaiStore): (() => void) => {
  let sessionId = getActiveSession()?.sessionId;
  return subscribeToSessionStore(() => {
    const next = getActiveSession()?.sessionId;
    if (next === sessionId) return;
    const previous = sessionId;
    sessionId = next;
    if (previous !== undefined) forgetComposerStateOfSession(store);
  });
};
