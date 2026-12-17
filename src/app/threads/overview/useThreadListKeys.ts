import type { RefObject } from 'react';
import { useStore } from 'jotai';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { phoneLayerOpenAtom } from '../../navigation/phoneNavDrawer';
import { useShortcut } from '../../shortcuts/useShortcut';
import {
  compactCardKey,
  compactViewOf,
  focusCardBeside,
  focusFirstVisibleCompactCard,
  isVisibleCompactCard,
  navigationIn,
} from './compactCardKeys';

// The overview column and the side thread (live or collapsed) are siblings in the panel row.
const OVERVIEW_COLUMN = '[data-panel-row] > *';

/** Remappable list chords leave nested card controls to their own keys. */
export function useThreadListKeys({
  hostRef,
  listSelector,
  blocked,
  pins,
  prepareResolve,
  standalone,
}: {
  hostRef: RefObject<HTMLElement | null>;
  listSelector: string;
  blocked: boolean;
  pins: ReadonlySet<string>;
  prepareResolve: (id: string) => (() => void) | undefined;
  standalone: boolean;
}): void {
  const paused = usePanePaused();
  const store = useStore();
  const activeView = () =>
    blocked || paused || store.get(phoneLayerOpenAtom)
      ? null
      : (hostRef.current?.querySelector<HTMLElement>(listSelector) ?? null);
  const focusedCard = (event: KeyboardEvent, view = activeView()) => {
    const card = view?.ownerDocument.activeElement;
    // Covers make the hidden subtree inert, but a side-panel list can still be visible.
    if (!view || (event.target && event.target !== card) || !isVisibleCompactCard(card, view))
      return undefined;
    const nav = navigationIn(view);
    const id = compactCardKey(card, nav?.idOf);
    return { card, view, id, nav };
  };
  // Rooms own their own entry. A standalone list can enter from its column or outside the row.
  const enter = (event: KeyboardEvent, view: HTMLElement | null) => {
    if (!standalone || !view) return false;
    const column = view.closest(OVERVIEW_COLUMN);
    const focused = view.ownerDocument.activeElement;
    if (
      !column ||
      (event.target && event.target !== focused) ||
      (focused !== view && compactViewOf(focused)) ||
      (column.parentElement?.contains(focused) && !column.contains(focused))
    )
      return false;
    // The shortcut root blocks portal overlays, but the toolbar popovers are inline.
    return !hasOpenOverlay() && focusFirstVisibleCompactCard(view);
  };
  const stepCard = (event: KeyboardEvent, direction: -1 | 1) => {
    const view = activeView();
    const from = focusedCard(event, view);
    return from ? focusCardBeside(from.view, from.id, direction, true) : enter(event, view);
  };
  useShortcut('previousThread', (event) => stepCard(event, -1));
  useShortcut('nextThread', (event) => stepCard(event, 1));
  useShortcut(
    'openThread',
    (event) => {
      const view = activeView();
      const from = focusedCard(event, view);
      if (!from) return enter(event, view);
      from.card.click();
      return true;
    },
    standalone
  );
  useShortcut(
    'leaveThread',
    (event) => {
      const composer = focusedCard(event)
        ?.view.closest(OVERVIEW_COLUMN)
        ?.querySelector<HTMLElement>('[data-space-composer] [contenteditable="true"]');
      if (!composer || composer.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
      composer.focus();
      return composer.ownerDocument.activeElement === composer;
    },
    standalone
  );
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
    resolve();
    return true;
  });
}
