import { atom, type createStore } from 'jotai';
import { type MatrixClient, type Room } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import type { TUploadItem } from '../matrix/state/upload';
import type { TUploadContent } from '../matrix/matrix';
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

export const takeSendDraftSnapshot = (draft?: SendDraftSnapshot, stop?: PendingUploadStop) => {
  if (!draft) return undefined;
  const fragment = (stop === 'dispose' ? draft.fragmentOnDispose : undefined) ?? draft.fragment;
  draft.fragment = draft.fragmentOnDispose = undefined;
  return fragment;
};
export type PendingUploadSend = {
  room: Room;
  fromCompact?: boolean;
  caption?: string;
  /** One recoverable draft, distinct from the wire caption and its row preview. */
  captionDraft?: SendDraftSnapshot;
  rollback?: (pending: PendingUploadSend, stop: PendingUploadStop) => void;
  items: TUploadItem[];
  cancellable: boolean;
  active: () => boolean;
  admit: () => boolean;
  cancel: () => void;
  finish: (stop?: PendingUploadStop) => void;
  replace: (old: TUploadItem, next: TUploadItem) => void;
  /** After handoff the session owns settlement, including after the pending row leaves. */
  abortSession?: (stop: PendingUploadStop) => void;
  promote?: (id: string) => boolean;
};

export const pendingUploadSendsAtom = atom<ReadonlyMap<string, PendingUploadSend>>(new Map());
/** Paste recovery owns the remaining files until it publishes the caption or gives it up. */
export const pendingUploadRecoveryWritesAtom = atom<
  readonly { key: string; files: readonly TUploadContent[] }[]
>([]);
export const hasPendingUploadWork = (store: ReturnType<typeof createStore>): boolean =>
  store.get(pendingUploadSendsAtom).size > 0 ||
  store.get(pendingUploadRecoveryWritesAtom).length > 0;
export const claimedUploadFilesAtom = atom((get) => {
  const sends = get(pendingUploadSendsAtom).values();
  const writes = get(pendingUploadRecoveryWritesAtom);
  return new Set([
    ...[...sends].flatMap(({ items }) => items.map(({ file }) => file)),
    ...writes.flatMap(({ files }) => files),
  ]);
});

export const claimPendingUpload = (
  store: ReturnType<typeof createStore>,
  key: string,
  mx: MatrixClient,
  details: Pick<
    PendingUploadSend,
    'room' | 'caption' | 'items' | 'fromCompact' | 'rollback' | 'captionDraft'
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
    cancellable: true,
    active: () => store.get(pendingUploadSendsAtom).get(key) === pending,
    admit: () => {
      if (pending.cancellable && pending.active()) {
        pending.cancellable = false;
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
      if (restore && pending.rollback) pending.rollback(pending, stop);
      const fragment =
        restore && !pending.rollback ? takeSendDraftSnapshot(pending.captionDraft) : undefined;
      if (fragment) onFinish(stop, fragment);
      else onFinish(stop);
    },
    replace: (old, next) => {
      if (!pending.active()) return;
      pending.items = pending.items.map((item) => (item.file === old.file ? next : item));
      publish(pending);
    },
  };
  const unhook = onClientClose(mx, () => pending.finish('dispose'));
  publish(pending);
  return pending;
};
