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
const NO_CANVAS_WORK: readonly string[] = [];
const noCanvasWork = atom(() => NO_CANVAS_WORK);

/** The room's timeline and side panel share one list of hosts with staged answers. */
export const CanvasWorkContext = createContext<ReturnType<typeof createCanvasWork> | null>(null);
export const useCanvasWork = () => useContext(CanvasWorkContext) ?? noCanvasWork;

export function useReportCanvasWork(staged: RefObject<unknown>) {
  const work = useContext(CanvasWorkContext);
  const store = useStore();
  const id = useId();
  const report = useCallback(
    (pending: boolean) => {
      if (!work) return;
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
