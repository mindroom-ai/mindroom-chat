import { createContext } from 'react';

/** The second column's capability for cards on the active room or overview. */
export type SecondThreadControl = {
  offers: (roomId: string, rootId: string) => boolean;
  open: (roomId: string, rootId: string) => void;
};

export const SecondThreadContext = createContext<SecondThreadControl | undefined>(undefined);

/** In-thread links can open the main address from a side conversation on an overview. */
export const KeptOverviewLinksContext = createContext(false);

/**
 * The drag data type of a thread card dragged toward the second column: JSON `{ roomId, rootId }` (plus `keep` for a live header).
 * The room page reads it as the drag starts (`useThreadDrag`).
 */
export const THREAD_DRAG_TYPE = 'application/x-mindroom-thread';

export type ThreadDragData = { roomId: string; rootId: string; keep?: true };

// A side thread owns events from its React tree, including its portaled controls.
const secondThreadKeys = new WeakMap<Event, ThreadDragData>();
export const noteSecondThreadKey = (event: Event, thread: ThreadDragData): void => {
  secondThreadKeys.set(event, thread);
};
export const getSecondThreadKeyTarget = (event: Event) => secondThreadKeys.get(event);

export const sameThread = (a: ThreadDragData | undefined, b: ThreadDragData | undefined): boolean =>
  !!a && !!b && a.roomId === b.roomId && a.rootId === b.rootId;

// A Keep invokes the source header's real exit action, never a command from a payload.
const keepActions = new WeakMap<DataTransfer, () => void>();
export const keepActionForDrag = (data: DataTransfer | null) =>
  data ? keepActions.get(data) : undefined;

/** Puts the thread in a drag about to start, to be moved (into the second column). */
export const setThreadDragData = (
  data: DataTransfer,
  { roomId, rootId }: Omit<ThreadDragData, 'keep'>,
  keep?: () => void
): void => {
  if (keep) keepActions.set(data, keep);
  data.setData(
    THREAD_DRAG_TYPE,
    JSON.stringify({ roomId, rootId, ...(keep ? { keep: true } : {}) })
  );
  // eslint-disable-next-line no-param-reassign -- how a drag source says what it allows
  data.effectAllowed = 'move';
};

/** The thread a drag that starts carries, when it carries one. */
export const readThreadDragData = (
  data: DataTransfer | null | undefined
): ThreadDragData | undefined => {
  const raw = data?.getData(THREAD_DRAG_TYPE);
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const { roomId, rootId, keep } = value as Record<string, unknown>;
    return typeof roomId === 'string' && typeof rootId === 'string'
      ? { roomId, rootId, ...(keep === true ? { keep } : {}) }
      : undefined;
  } catch {
    return undefined;
  }
};
