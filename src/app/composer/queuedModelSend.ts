import { atom, type createStore } from 'jotai';
import { getSafeLocalStorage } from '../lib/safeLocalStorage';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import type { getPendingThreadModelChange } from '../models/modelController';
import { captureAccountGuard } from './capture/liveCapture';
import { reportQueuedModelSendProblem } from './dictation/dictationErrorTarget';
import { createMountedComposerRegistry } from './mountedComposerRegistry';
import { pendingUploadSendsAtom, type PendingUploadSend } from './pendingUploadSend';
import { isAttachmentClaimed } from './roomInputAttachmentAccess';
import { uploadItemsForDraft } from './uploadDraftOffers';
import {
  getMsgDraftStorageKey,
  queuedModelSendsAtom,
  roomIdToMsgDraftAtomFamily,
  type ModelSendProblem,
  type QueuedModelSend,
  type StagedList,
} from './roomInputDrafts';

type MountedComposer = {
  mx: MatrixClient;
  readDocument: () => string;
  hasConflictingWork: (withFiles: boolean) => boolean;
  report: (problem: ModelSendProblem) => void;
  onReady: () => void;
};

const owners = createMountedComposerRegistry<MountedComposer>();
export const registerMountedModelSendOwner = owners.register;

type WaitOptions = Parameters<typeof reportQueuedModelSendProblem>[2] & {
  store: ReturnType<typeof createStore>;
  key: string;
  actualThreadId: string | undefined;
  change: NonNullable<ReturnType<typeof getPendingThreadModelChange>>;
  document: string;
  board: StagedList;
  attachmentDraftKey?: string;
  pending?: PendingUploadSend;
};

/** Holds the Send press, not the composer, until the picked model is confirmed. */
export const waitForQueuedModelSend = async (options: WaitOptions) => {
  const { mx, store, key, roomId, actualThreadId, change, document, pending } = options;
  if (isClientDeactivated(mx) || store.get(queuedModelSendsAtom).has(key)) return undefined;
  const sameAccount = captureAccountGuard(store);
  const userId = mx.getUserId();
  const accountActive = () =>
    sameAccount() && !isClientDeactivated(mx) && mx.getUserId() === userId;
  const draft = roomIdToMsgDraftAtomFamily(key);
  const initialDraft = store.get(draft);
  const saved = JSON.stringify(initialDraft);
  const savedRaw = initialDraft.length ? saved : null;
  const storageKey = getMsgDraftStorageKey(key);
  const persistedDraftMatches = () => {
    // The cached draft atom cannot see writes from a different tab.
    const storage = getSafeLocalStorage();
    try {
      return !storage || storage.getItem(storageKey) === savedRaw;
    } catch {
      return false;
    }
  };
  const stagedWork =
    !pending &&
    atom(
      (get) =>
        get(options.board.pendingStaging) > 0 ||
        uploadItemsForDraft(get, options.board, options.attachmentDraftKey).some(
          (item) => !isAttachmentClaimed(item, get)
        )
    );
  const owner = () => owners.get(store, key, (candidate) => candidate.mx === mx);
  const report = (problem: ModelSendProblem) => {
    if (!accountActive()) return;
    const mounted = owner();
    if (mounted) mounted.report(problem);
    else reportQueuedModelSendProblem(store, problem, options);
  };
  const publish = (value?: QueuedModelSend) => {
    const next = new Map(store.get(queuedModelSendsAtom));
    if (value) next.set(key, value);
    else next.delete(key);
    store.set(queuedModelSendsAtom, next);
  };
  let waiting = true;
  let cancelWait!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    cancelWait = resolve;
  });
  const isCurrent = () => store.get(queuedModelSendsAtom).get(key) === entry;
  const stopWatching = () => {
    if (!waiting) return;
    waiting = false;
    unsubscribeDraft();
    unsubscribeStaging?.();
    unsubscribeUpload?.();
  };
  const finish = () => {
    if (!isCurrent()) return;
    stopWatching();
    unbind();
    publish();
    cancelWait();
  };
  const draftMatches = () =>
    JSON.stringify(store.get(draft)) === saved &&
    (owner()?.readDocument() ?? document) === document &&
    persistedDraftMatches();
  const cancel = () => {
    if (!waiting || !isCurrent()) return false;
    finish();
    pending?.finish('restore');
    return true;
  };
  const cancelIfEdited = () => {
    if (!waiting) return false;
    if (
      draftMatches() &&
      !(stagedWork && store.get(stagedWork)) &&
      !owner()?.hasConflictingWork(!!pending)
    )
      return false;
    if (!cancel()) return false;
    report('modelChangeDraftEdited');
    return true;
  };
  const abort = () => {
    finish();
    pending?.finish('dispose');
  };
  const entry: QueuedModelSend = { mx, cancel, cancelIfEdited, abort };
  const unsubscribeDraft = store.sub(draft, () => void cancelIfEdited());
  const unsubscribeStaging = stagedWork
    ? store.sub(stagedWork, () => void cancelIfEdited())
    : undefined;
  const unsubscribeUpload =
    pending &&
    store.sub(pendingUploadSendsAtom, () => {
      if (!pending.active()) finish();
    });
  const unbind = onClientDeactivate(mx, abort);
  publish(entry);
  await Promise.race([change.settled, cancelled]);
  if (!isCurrent()) return undefined;
  if (!accountActive()) {
    abort();
    return undefined;
  }
  if (cancelIfEdited()) return undefined;
  if (!change.isApplied()) {
    finish();
    pending?.finish('restore');
    report('modelChangeNotConfirmed');
    return undefined;
  }
  // Pending uploads own all delivery and retries after confirmation. For text alone, keep
  // only the duplicate-press lock until the session consumes the still-saved draft.
  if (pending) finish();
  else stopWatching();
  owner()?.onReady();
  return {
    finish,
    clearDraft: () => {
      if (!accountActive() || !draftMatches()) return false;
      store.set(draft, []);
      return true;
    },
    beforeSend: (room: Room, threadId?: string) => {
      if (!accountActive()) return false;
      const applied = change.isApplied() && room.roomId === roomId && threadId === actualThreadId;
      if (!applied) report('modelChangeNotConfirmed');
      return applied;
    },
  };
};
