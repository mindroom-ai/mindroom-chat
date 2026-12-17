import { atom, type createStore } from 'jotai';
import { type MatrixClient, type Room } from 'matrix-js-sdk';
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import type { TUploadItem } from '../matrix/state/upload';

export type PendingUploadStop = 'restore' | 'dispose';
export type PendingUploadSend = {
  room: Room;
  caption?: string;
  items: TUploadItem[];
  cancellable: boolean;
  active: () => boolean;
  admit: () => boolean;
  cancel: () => void;
  finish: (stop?: PendingUploadStop) => void;
  replace: (old: TUploadItem, next: TUploadItem) => void;
  /** True when an issued request still owns settlement after the pending row leaves. */
  abortSession?: (stop: PendingUploadStop) => true | void;
  promote?: (id: string) => boolean;
};

export const pendingUploadSendsAtom = atom<ReadonlyMap<string, PendingUploadSend>>(new Map());
export const claimedUploadFilesAtom = atom((get) => {
  const sends = get(pendingUploadSendsAtom).values();
  return new Set([...sends].flatMap(({ items }) => items.map(({ file }) => file)));
});

export const claimPendingUpload = (
  store: ReturnType<typeof createStore>,
  key: string,
  mx: MatrixClient,
  details: Pick<PendingUploadSend, 'room' | 'caption' | 'items'>,
  onFinish: (stop?: PendingUploadStop, awaitingDelivery?: true) => void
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
      if (stop && pending.abortSession?.(stop)) onFinish(stop, true);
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
