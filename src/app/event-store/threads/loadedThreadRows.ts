import { createContext } from 'react';
import { atom, type PrimitiveAtom } from 'jotai';
import type { MatrixEvent, Room } from 'matrix-js-sdk';

export type LoadedThreadRows = {
  room: Room;
  threadId: string;
  rows: readonly MatrixEvent[];
  /** Undefined while opening; true only if the displayed history covers the thread. */
  complete?: boolean;
};

/** The open thread's materialized own rows, shared only with its conversation dock. */
export const LoadedThreadRowsContext = createContext<
  PrimitiveAtom<LoadedThreadRows | undefined> | undefined
>(undefined);
export const emptyLoadedThreadRows = atom<LoadedThreadRows | undefined>(() => undefined);
