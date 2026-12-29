import { atom, useStore } from 'jotai';
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
} from 'react';
import { usePassivePeek } from '../lib/hooks/usePaneCollapsed';
import { destinationNoticeAtom } from './destinationContext';

export type UnsavedWorkKind = 'transient' | 'automatic';
export const ROOM_TIMELINE_BESIDE_THREAD = Symbol('room timeline beside a thread');
type WorkPanel = string | typeof ROOM_TIMELINE_BESIDE_THREAD;
type UnsavedWork = { id: string; kind: UnsavedWorkKind; panel?: WorkPanel; canvasId?: string };

export const createUnsavedAnswers = () => atom<readonly UnsavedWork[]>([]);
export type UnsavedAnswers = ReturnType<typeof createUnsavedAnswers>;
const NO_ANSWERS: readonly UnsavedWork[] = [];
const noAnswers = atom(() => NO_ANSWERS);

/** All panes of the routed surface share one list of owners holding unsaved work. */
export const UnsavedAnswersContext = createContext<UnsavedAnswers | null>(null);
export const useUnsavedAnswers = () => useContext(UnsavedAnswersContext) ?? noAnswers;
export const UnsavedPanelContext = createContext<WorkPanel | undefined>(undefined);

export const hasTransientWork = (
  owners: readonly UnsavedWork[],
  affects?: (owner: UnsavedWork) => boolean
) => owners.some((owner) => owner.kind === 'transient' && (!affects || affects(owner)));

/** Check before a same-place switch takes the kept thread's side panel. */
export function useAllowKeptThreadReplacement() {
  const store = useStore();
  const answers = useUnsavedAnswers();
  return useCallback(() => {
    if (hasTransientWork(store.get(answers), (owner) => owner.panel === 'thread')) {
      store.set(destinationNoticeAtom, 'unfinishedWork');
      return false;
    }
    if (store.get(destinationNoticeAtom) === 'unfinishedWork')
      store.set(destinationNoticeAtom, undefined);
    return true;
  }, [answers, store]);
}

/** A ref-backed owner can also report immediately, before React commits. */
export function useReportUnsavedAnswer(dirty: boolean | RefObject<unknown>, canvasId?: string) {
  const answers = useContext(UnsavedAnswersContext);
  // Parked navigation layers do not own the current route; folded panels still do.
  const work = usePassivePeek() ? null : answers;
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
