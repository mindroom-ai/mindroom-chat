import { atom, useStore } from 'jotai';
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
} from 'react';

export const createCanvasWork = () => atom<readonly string[]>([]);
const noCanvasWork = createCanvasWork();

/** The room's timeline and side panel share one list of hosts with staged answers. */
export const CanvasWorkContext = createContext(noCanvasWork);
export const useCanvasWork = () => useContext(CanvasWorkContext);

export function useReportCanvasWork(staged: RefObject<unknown>) {
  const work = useCanvasWork();
  const store = useStore();
  const id = useId();
  const report = useCallback(
    (pending: boolean) => {
      if (work === noCanvasWork) return;
      store.set(work, (hosts) => {
        if (hosts.includes(id) === pending) return hosts;
        return pending ? [...hosts, id] : hosts.filter((host) => host !== id);
      });
    },
    [id, store, work]
  );
  useLayoutEffect(() => {
    report(!!staged.current);
    return () => report(false);
  }, [report, staged]);
  return report;
}
