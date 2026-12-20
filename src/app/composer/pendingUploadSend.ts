import { atom, type createStore } from 'jotai';
import { type MatrixClient, type Room } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { isEmptyEditor } from '../editor/utils';
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import type { AttachmentBatch } from './roomInputAttachmentAccess';
import type { TUploadContent } from '../matrix/matrix';
import type { TUploadItem } from '../matrix/state/upload';
import type { UploadDraftRecovery } from './recoverUploadDraft';

export type PendingUploadStop = 'restore' | 'dispose';

export type SendDraftSnapshot = {
  fragment?: Descendant[];
  /** Typed text only when the paused dictation journal still owns the transcript. */
  fragmentOnDispose?: Descendant[];
  recovery?: UploadDraftRecovery;
  /** Kept by the recorder or deferred dictation journal, not by the attachment board. */
  externalVoice?: TUploadContent;
};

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
export type PendingUploadSend = {
  room: Room;
  fromCompact?: boolean;
  caption?: string;
  /** One recoverable draft, distinct from the wire caption and its row preview. */
  captionDraft?: SendDraftSnapshot;
  rollback?: (stop: PendingUploadStop) => void;
  batch: AttachmentBatch;
  expectedCount: number;
  /** Keep the admitted preview stable while individual events acknowledge. */
  admittedPreview?: readonly TUploadItem[];
  cancellable: boolean;
  active: () => boolean;
  admit: () => boolean;
  cancel: () => void;
  finish: (stop?: PendingUploadStop) => void;
  /** After handoff the session owns settlement, including after the pending row leaves. */
  abortSession?: (stop: PendingUploadStop) => void;
  promote?: (id: string) => boolean;
};

export const pendingUploadSendsAtom = atom<ReadonlyMap<string, PendingUploadSend>>(new Map());
/** Paste recovery owns the remaining files until it publishes the caption or gives it up. */
export const pendingUploadRecoveryWritesAtom = atom<
  readonly { key: string; batch: AttachmentBatch }[]
>([]);
export const hasPendingUploadWork = (store: ReturnType<typeof createStore>): boolean =>
  store.get(pendingUploadSendsAtom).size > 0 ||
  store.get(pendingUploadRecoveryWritesAtom).length > 0;
export const claimedUploadFilesAtom = atom(
  (get) =>
    new Set(
      [...get(pendingUploadSendsAtom).values(), ...get(pendingUploadRecoveryWritesAtom)].flatMap(
        ({ batch }) => get(batch.members).map(({ file }) => file)
      )
    )
);

export const claimPendingUpload = (
  store: ReturnType<typeof createStore>,
  key: string,
  mx: MatrixClient,
  details: Pick<
    PendingUploadSend,
    'room' | 'caption' | 'batch' | 'fromCompact' | 'rollback' | 'captionDraft'
  >,
  onFinish: (stop?: PendingUploadStop, restoredCaption?: Descendant[]) => void
): PendingUploadSend | undefined => {
  if (store.get(pendingUploadSendsAtom).has(key) || isClientClosed(mx)) return undefined;
  const publish = (value?: PendingUploadSend) => {
    const next = new Map(store.get(pendingUploadSendsAtom));
    if (value) next.set(key, value);
    else next.delete(key);
    store.set(pendingUploadSendsAtom, next);
  };
  const pending: PendingUploadSend = {
    ...details,
    expectedCount: details.batch.items.length,
    cancellable: true,
    active: () => store.get(pendingUploadSendsAtom).get(key) === pending,
    admit: () => {
      if (pending.cancellable && pending.active()) {
        pending.cancellable = false;
        pending.admittedPreview = pending.batch.items;
        publish(pending);
      }
      return pending.active();
    },
    cancel: () => {
      if (pending.cancellable) pending.finish('restore');
    },
    finish: (stop) => {
      if (!pending.active()) return;
      publish();
      unhook();
      const restore = stop && !pending.abortSession;
      if (stop) pending.abortSession?.(stop);
      if (restore && pending.rollback) pending.rollback(stop);
      else if (!pending.abortSession) pending.batch.settle();
      const fragment =
        restore && !pending.rollback
          ? takeSendDraftSnapshot(pending.captionDraft, stop, pending.batch)
          : undefined;
      if (fragment) onFinish(stop, fragment);
      else onFinish(stop);
    },
  };
  const unhook = onClientClose(mx, () => pending.finish('dispose'));
  publish(pending);
  return pending;
};
