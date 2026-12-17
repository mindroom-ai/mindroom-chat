import { atom, useStore } from 'jotai';
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
} from 'react';

export const createUnsavedAnswers = () => atom<readonly string[]>([]);
const NO_ANSWERS: readonly string[] = [];
const noAnswers = atom(() => NO_ANSWERS);

/** The room's timeline and side panel share one list of owners holding unsaved answers. */
export const UnsavedAnswersContext = createContext<ReturnType<typeof createUnsavedAnswers> | null>(
  null
);
export const useUnsavedAnswers = () => useContext(UnsavedAnswersContext) ?? noAnswers;

/** A ref-backed owner can also report immediately, before React commits. */
export function useReportUnsavedAnswer(dirty: boolean | RefObject<unknown>) {
  const work = useContext(UnsavedAnswersContext);
  const store = useStore();
  const id = useId();
  const report = useCallback(
    (pending: boolean) => {
      if (!work) return;
      store.set(work, (owners) => {
        if (owners.includes(id) === pending) return owners;
        return pending ? [...owners, id] : owners.filter((owner) => owner !== id);
      });
    },
    [id, store, work]
  );
  useLayoutEffect(() => {
    report(typeof dirty === 'boolean' ? dirty : !!dirty.current);
  }, [dirty, report]);
  useLayoutEffect(() => () => report(false), [report]);
  return report;
}
