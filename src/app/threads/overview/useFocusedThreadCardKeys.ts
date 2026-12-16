import type { RefObject } from 'react';
import { useStore } from 'jotai';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { phoneLayerOpenAtom } from '../../navigation/phoneNavDrawer';
import { useShortcut } from '../../shortcuts/useShortcut';
import type { PrepareResolveWrite } from '../tags/useMutateThreadTags';
import type { PrepareCardResolve } from './resolveReturn';
import {
  compactCardKey,
  focusCardBeside,
  isVisibleCompactCard,
  navigationIn,
} from './compactCardKeys';

/** Remappable chords are owned by the visible primary card, not its nested actions. */
export function useFocusedThreadCardKeys({
  hostRef,
  listSelector,
  blocked,
  pins,
  prepareResolve,
  prepareWrite,
}: {
  hostRef: RefObject<HTMLElement | null>;
  listSelector: string;
  blocked: boolean;
  pins: ReadonlySet<string>;
  prepareResolve: (id: string) => ((observe?: PrepareResolveWrite) => void) | undefined;
  prepareWrite?: PrepareCardResolve;
}): void {
  const paused = usePanePaused();
  const store = useStore();
  const focusedCard = (event: KeyboardEvent) => {
    if (blocked || paused || store.get(phoneLayerOpenAtom)) return undefined;
    const view = hostRef.current?.querySelector<HTMLElement>(listSelector) ?? null;
    const card = view?.ownerDocument.activeElement;
    // Covers make the hidden subtree inert, but a side-panel list can still be visible.
    if (!view || (event.target && event.target !== card) || !isVisibleCompactCard(card, view))
      return undefined;
    const nav = navigationIn(view);
    const id = compactCardKey(card, nav?.idOf);
    return { card, view, id, nav };
  };
  const stepCard = (event: KeyboardEvent, direction: -1 | 1) => {
    const from = focusedCard(event);
    return !!from && focusCardBeside(from.view, from.id, direction, true);
  };
  useShortcut('previousThread', (event) => stepCard(event, -1));
  useShortcut('nextThread', (event) => stepCard(event, 1));
  useShortcut('resolveThread', (event) => {
    const from = focusedCard(event);
    if (!from) return false;
    const { card, view, id, nav } = from;
    const ids = nav?.ids;
    // Even when this card can't change, the chord does not resolve a different open thread.
    if (!ids?.includes(id) || pins.has(id) || !isConfirmedMatrixEventId(card.dataset.threadRootId))
      return true;
    const resolve = prepareResolve(id);
    if (!resolve) return true;
    if (ids.length > 1 && focusCardBeside(view, id, ids.at(-1) === id ? -1 : 1, true)) {
      // An off-window Columns target mounts on scroll. Don't recover the resolving card.
      if (card.ownerDocument.activeElement === card && card.closest('[data-compact-column-body]'))
        view.focus({ preventScroll: true });
    }
    resolve(prepareWrite && ((stillResolved) => prepareWrite(card, stillResolved)));
    return true;
  });
}
