import { atom, useStore } from 'jotai';
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
} from 'react';

export type UnsavedWorkKind = 'transient' | 'automatic';
type UnsavedWork = { id: string; kind: UnsavedWorkKind; panel?: string; canvasId?: string };

export const createUnsavedAnswers = () => atom<readonly UnsavedWork[]>([]);
const NO_ANSWERS: readonly UnsavedWork[] = [];
const noAnswers = atom(() => NO_ANSWERS);

/** The room's timeline and side panel share one list of owners holding unsaved work. */
export const UnsavedAnswersContext = createContext<ReturnType<typeof createUnsavedAnswers> | null>(
  null
);
export const useUnsavedAnswers = () => useContext(UnsavedAnswersContext) ?? noAnswers;
export const UnsavedPanelContext = createContext<string | undefined>(undefined);

export const hasTransientWork = (
  owners: readonly UnsavedWork[],
  affects?: (owner: UnsavedWork) => boolean
) => owners.some((owner) => owner.kind === 'transient' && (!affects || affects(owner)));

/** A ref-backed owner can also report immediately, before React commits. */
export function useReportUnsavedAnswer(dirty: boolean | RefObject<unknown>, canvasId?: string) {
  const work = useContext(UnsavedAnswersContext);
  const panel = useContext(UnsavedPanelContext);
  const store = useStore();
  const id = useId();
  const report = useCallback(
    (pending: boolean, kind: UnsavedWorkKind = 'transient') => {
      if (!work) return;
      store.set(work, (owners) => {
        const current = owners.find((owner) => owner.id === id);
        const unchanged =
          current?.kind === kind && current.panel === panel && current.canvasId === canvasId;
        if (pending ? unchanged : !current) return owners;
        const rest = owners.filter((owner) => owner.id !== id);
        return pending ? [...rest, { id, kind, panel, canvasId }] : rest;
      });
    },
    [canvasId, id, panel, store, work]
  );
  useLayoutEffect(() => {
    report(typeof dirty === 'boolean' ? dirty : !!dirty.current);
  }, [dirty, report]);
  useLayoutEffect(() => () => report(false), [report]);
  return report;
}
