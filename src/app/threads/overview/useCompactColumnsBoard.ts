import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  captureScrollAnchors,
  watchScrollViewport,
  type ReportScrollViewport,
  type ColumnViewport,
  type ScrollAnchorMemory,
  type ScrollAnchorSnapshot,
} from '../../ui/scrollAnchorMemory';
import { compactCardNavigation, focusCompactCardAt } from './compactCardKeys';
import { CardTile } from './CompactThreadColumns.css';
import type {
  CompactColumnPlacers,
  CompactColumnPosition,
  PlaceColumnCard,
} from './CompactOpenColumnBody';
import {
  isCompactThreadSectionId,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { rowIdToCardId } from './useCompactBodyCards';
import { useCompactFocusRecovery } from './useCompactFocusRecovery';

type ScopeColumnsMemory = {
  scrollLeft?: number;
  positions: Map<CompactThreadSectionId, CompactColumnPosition>;
};
const columnsMemories = new WeakMap<ScrollAnchorMemory, Map<string, ScopeColumnsMemory>>();

const getScopeColumnsMemory = (
  memory: ScrollAnchorMemory,
  scopeKey: string
): ScopeColumnsMemory => {
  let scopes = columnsMemories.get(memory);
  if (!scopes) {
    scopes = new Map();
    columnsMemories.set(memory, scopes);
  }
  let scope = scopes.get(scopeKey);
  if (!scope) {
    scope = { positions: new Map() };
    scopes.set(scopeKey, scope);
  }
  return scope;
};

/** Set only the existing board memory, before the first populated mount. */
export const seedCompactColumnsPosition = (
  memory: ScrollAnchorMemory,
  scopeKey: string,
  position: ColumnViewport
) => {
  const scope = getScopeColumnsMemory(memory, scopeKey);
  if (scope.scrollLeft !== undefined || scope.positions.size) return false;
  scope.scrollLeft = position.left;
  for (const panel of position.panels) {
    const { id } = panel;
    if (!isCompactThreadSectionId(id)) continue;
    scope.positions.set(id, { top: panel.top, row: panel.row });
  }
  return true;
};

const firstVisibleColumnRow = (body: HTMLElement, viewport: DOMRect) => {
  const first = Number(body.dataset.firstCardIndex);
  for (const tile of body.querySelectorAll<HTMLElement>(`.${CardTile}`)) {
    const index = Number(tile.dataset.index) - first;
    if (index < 0) continue;
    const { top, bottom } = tile.getBoundingClientRect();
    if (top >= viewport.bottom) break;
    if (bottom > viewport.top) return { index, offset: top - viewport.top };
  }
  return undefined;
};

export type UseCompactColumnsBoardOptions = {
  viewRef: RefObject<HTMLElement | null>;
  scopeKey: string;
  sections: readonly CompactThreadSection[];
  departingId?: string;
  folded: readonly CompactThreadSectionId[];
  scrollMemory: ScrollAnchorMemory;
  onViewport?: ReportScrollViewport;
  getRowId?: (row: Element) => string | undefined;
};

/** Board-wide logical order, navigation and scoped viewport memory. Each column owns its window. */
export const useCompactColumnsBoard = ({
  viewRef,
  scopeKey,
  sections,
  departingId,
  folded,
  scrollMemory,
  onViewport,
  getRowId,
}: UseCompactColumnsBoardOptions) => {
  const scopeState = getScopeColumnsMemory(scrollMemory, scopeKey);
  const [hadSavedColumnsOnMount] = useState(
    () =>
      scopeState.scrollLeft !== undefined ||
      [...scopeState.positions.values()].some(({ top }) => top > 0)
  );
  const boardRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!board) return undefined;
    board.scrollLeft = scopeState.scrollLeft ?? 0;
    const save = () => {
      scopeState.scrollLeft = board.scrollLeft;
    };
    board.addEventListener('scroll', save, { passive: true });
    return () => {
      if (board.clientWidth > 0) save();
      board.removeEventListener('scroll', save);
    };
  }, [scopeState]);

  const [placers] = useState<CompactColumnPlacers>(() => new Set());
  const cancelPlacement = useRef<() => void>(undefined);
  const allOpenIds = useMemo(() => {
    const foldedSet = new Set(folded);
    return sections.flatMap((section) =>
      foldedSet.has(section.id) ? [] : section.rootIds.filter((id) => id !== departingId)
    );
  }, [departingId, folded, sections]);
  const idOf = useMemo(() => rowIdToCardId(getRowId), [getRowId]);
  const placeCard = useCallback<PlaceColumnCard>(
    (id, complete) => {
      cancelPlacement.current?.();
      cancelPlacement.current = undefined;
      for (const place of placers) {
        const cancel = place(id, complete);
        if (!cancel) continue;
        cancelPlacement.current = cancel;
        return cancel;
      }
      return undefined;
    },
    [placers]
  );
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    const nav: NonNullable<ReturnType<typeof compactCardNavigation.get>> = {
      ids: allOpenIds,
      idOf,
      focus: (id, target) => {
        const doc = view.ownerDocument;
        const from = doc.activeElement;
        return (
          id !== undefined &&
          !!placeCard(id, (card) => {
            const active = doc.activeElement;
            if (active === from || active === view || active === doc.body)
              focusCompactCardAt(card, target, true);
          })
        );
      },
    };
    compactCardNavigation.set(view, nav);
    return () => {
      if (compactCardNavigation.get(view) === nav) compactCardNavigation.delete(view);
    };
  }, [allOpenIds, idOf, placeCard, viewRef]);

  const scheduleViewport = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!onViewport || !board) return undefined;
    const read = (departing = false) => {
      const { left, right, height } = board.getBoundingClientRect();
      if (height <= 0) return;
      const anchors: ScrollAnchorSnapshot['anchors'] = [];
      const panels: ColumnViewport['panels'] = [];
      for (const body of board.querySelectorAll<HTMLElement>('[data-compact-column-body]')) {
        const { compactColumnBody: id } = body.dataset;
        if (!isCompactThreadSectionId(id)) continue;
        const rect = body.getBoundingClientRect();
        const top = body.scrollTop;
        panels.push({ id, top, row: top > 0 ? firstVisibleColumnRow(body, rect) : undefined });
        if (rect.right > left && rect.left < right)
          anchors.push(...captureScrollAnchors(body, getRowId).anchors);
      }
      onViewport({ scrollTop: 0, anchors, columns: { left: board.scrollLeft, panels } }, departing);
    };
    const { schedule, stop } = watchScrollViewport(board, read);
    scheduleViewport.current = schedule;
    return () => {
      scheduleViewport.current = undefined;
      stop();
      read(true);
    };
  }, [getRowId, onViewport, scopeState]);
  const onWindowLayout = useCallback(() => scheduleViewport.current?.(), []);
  useLayoutEffect(onWindowLayout, [folded, sections, onWindowLayout]);

  const focusSnapshot = useCompactFocusRecovery({ viewRef, ids: allOpenIds, idOf });
  return {
    boardRef,
    focusSnapshot,
    hadSavedColumnsOnMount,
    allOpenIds,
    positions: scopeState.positions,
    placers,
    placeCard,
    onWindowLayout,
  };
};
