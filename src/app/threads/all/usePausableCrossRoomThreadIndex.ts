import { useMemo } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { crossRoomThreadIndexAtom } from '../cross-room/crossRoomThreadIndex';

/** Park on the current snapshot without subscribing to live updates. */
export function usePausableCrossRoomThreadIndex(paused: boolean, sessionKey: unknown) {
  const store = useStore();
  const source = useMemo(() => {
    void sessionKey; // A client switch takes a new snapshot even while parked.
    return paused ? atom(store.get(crossRoomThreadIndexAtom)) : crossRoomThreadIndexAtom;
  }, [paused, sessionKey, store]);
  return useAtomValue(source);
}
