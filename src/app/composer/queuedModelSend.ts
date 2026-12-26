import type { createStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import type { getPendingThreadModelChange } from '../models/modelController';
import { captureAccountGuard } from './capture/liveCapture';
import { reportDetachedSendProblem } from './dictation/dictationErrorTarget';
import { createMountedComposerRegistry } from './mountedComposerRegistry';
import { pendingUploadSendsAtom, type PendingUploadSend } from './pendingUploadSend';
import {
  queuedModelSendsAtom,
  roomIdToMsgDraftAtomFamily,
  type ModelSendProblem,
  type QueuedModelSend,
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

type WaitOptions = Parameters<typeof reportDetachedSendProblem>[2] & {
  store: ReturnType<typeof createStore>;
  key: string;
  actualThreadId: string | undefined;
  change: NonNullable<ReturnType<typeof getPendingThreadModelChange>>;
  document: string;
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
  const saved = JSON.stringify(store.get(draft));
  const owner = () => owners.get(store, key, (candidate) => candidate.mx === mx);
  const report = (problem: ModelSendProblem) => {
    if (!accountActive()) return;
    const mounted = owner();
    if (mounted) mounted.report(problem);
    else reportDetachedSendProblem(store, problem, options);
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
  const finish = () => {
    if (!isCurrent()) return;
    unsubscribeDraft();
    unsubscribeUpload?.();
    unbind();
    publish();
    cancelWait();
  };
  const draftMatches = () =>
    JSON.stringify(store.get(draft)) === saved &&
    (owner()?.readDocument() ?? document) === document;
  const cancel = () => {
    if (!waiting || !isCurrent()) return false;
    finish();
    pending?.finish('restore');
    return true;
  };
  const cancelIfEdited = () => {
    if (!waiting || (draftMatches() && !owner()?.hasConflictingWork(!!pending))) return false;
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
  waiting = false;
  unsubscribeDraft();
  owner()?.onReady();
  return {
    finish,
    clearDraft: () => {
      if (!isCurrent() || !accountActive() || !draftMatches()) return false;
      store.set(draft, []);
      return true;
    },
    beforeSend: (room: Room, threadId?: string) => {
      if (!isCurrent() || !accountActive()) return false;
      const applied = change.isApplied() && room.roomId === roomId && threadId === actualThreadId;
      if (!applied) report('modelChangeNotConfirmed');
      return applied;
    },
  };
};
