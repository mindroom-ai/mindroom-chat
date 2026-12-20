/** Shared file state for staged boards and active attachment claims. */
import { atom } from 'jotai';
import type { TUploadContent } from '../matrix/matrix';
import { createUploadAtom, type TUploadAtom, type TUploadItem } from '../matrix/state/upload';

export type UploadFileClaim = {
  replace: (file: TUploadContent, replacement?: TUploadItem) => void;
  withdraw: (file: TUploadContent) => void;
};

export const targetsUploadDraft = (target: string | null | undefined, draftKey?: string) =>
  target === undefined || target === (draftKey ?? null);

const createFileState = () => {
  const reservation = atom(0);
  const listeners = new Set<(status: number) => void>();
  const file = {
    upload: undefined as TUploadAtom | undefined,
    batches: new Set<UploadFileClaim>(),
    pastes: 0,
    reservation,
  };
  // A file can be observed as upload bytes or as the original paste bytes of a different file.
  const status = () => Number(file.batches.size > 0) + 2 * Number(file.pastes > 0);
  reservation.onMount = (set) => {
    listeners.add(set);
    set(status());
    return () => {
      listeners.delete(set);
    };
  };
  return Object.assign(file, { notify: () => listeners.forEach((set) => set(status())) });
};

// Withdrawal can reach a detached send, including across Fast Refresh or another store.
const hot = import.meta.hot?.data as
  { files?: WeakMap<TUploadContent, ReturnType<typeof createFileState>> } | undefined;
const files = hot?.files ?? new WeakMap<TUploadContent, ReturnType<typeof createFileState>>();
if (hot) hot.files = files;

export const fileState = (file: TUploadContent) => {
  const existing = files.get(file);
  if (existing) return existing;
  const state = createFileState();
  files.set(file, state);
  return state;
};

export const roomUploadAtomFamily = Object.assign(
  (file: TUploadContent) => (fileState(file).upload ??= createUploadAtom(file)),
  // Transport eviction must not evict a reservation on those same bytes.
  {
    remove: (file: TUploadContent) => {
      const state = files.get(file);
      if (state) state.upload = undefined;
    },
  }
);

export const updateClaimedItem = (file: TUploadContent, action: TUploadItem | 'withdraw') => {
  const batches = files.get(file)?.batches;
  // Changes can notify subscribers which claim the same file for another attempt.
  if (batches)
    [...batches].forEach((batch) => {
      if (action === 'withdraw') batch.withdraw(file);
      else batch.replace(file, action);
    });
};
