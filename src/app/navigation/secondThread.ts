import { createContext } from 'react';

/** The second column's capability for cards on the active room or overview. */
export type SecondThreadControl = {
  offers: (roomId: string, rootId: string) => boolean;
  open: (roomId: string, rootId: string) => void;
};

export const SecondThreadContext = createContext<SecondThreadControl | undefined>(undefined);

/**
 * The drag data type of a thread card dragged toward the second column: JSON `{ roomId, rootId }`.
 * The room page reads it as the drag starts (`useThreadDrag`).
 */
export const THREAD_DRAG_TYPE = 'application/x-mindroom-thread';

export type ThreadDragData = { roomId: string; rootId: string };

export const sameThread = (a: ThreadDragData | undefined, b: ThreadDragData | undefined): boolean =>
  !!a && !!b && a.roomId === b.roomId && a.rootId === b.rootId;

/** Puts the thread in a drag about to start, to be moved (into the second column). */
export const setThreadDragData = (data: DataTransfer, thread: ThreadDragData): void => {
  data.setData(THREAD_DRAG_TYPE, JSON.stringify(thread));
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
    const { roomId, rootId } = value as Record<string, unknown>;
    return typeof roomId === 'string' && typeof rootId === 'string'
      ? { roomId, rootId }
      : undefined;
  } catch {
    return undefined;
  }
};
