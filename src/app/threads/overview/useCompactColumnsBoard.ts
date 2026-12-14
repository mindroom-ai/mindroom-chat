import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import {
  captureScrollAnchors,
  watchScrollViewport,
  type ReportScrollViewport,
  type ColumnViewport,
  type ScrollAnchorMemory,
  type ScrollAnchorSnapshot,
} from '../../ui/scrollAnchorMemory';
import {
  compactCardNavigation,
  findCompactCard,
  focusCompactCardAt,
  type CompactCardFocusTarget,
} from './compactCardKeys';
import {
  COMPACT_COLUMN_CARDS_STEP,
  COMPACT_COLUMN_INITIAL_CARDS,
  getVisibleColumnCardIds,
} from './compactColumnsLayout';
import {
  isCompactThreadSectionId,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { rowIdToCardId } from './useCompactBodyCards';
import { useCompactFocusRecovery } from './useCompactFocusRecovery';

type ScopeColumnsMemory = {
  rendered?: true;
  scrollLeft?: number;
  scrollTops: Map<CompactThreadSectionId, number>;
  limits: Map<CompactThreadSectionId, number>;
};
const columnsMemories = new WeakMap<ScrollAnchorMemory, Map<string, ScopeColumnsMemory>>();

export const hasRenderedCompactColumns = (memory: ScrollAnchorMemory, scopeKey: string) =>
  columnsMemories.get(memory)?.get(scopeKey)?.rendered === true;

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
    scope = { scrollTops: new Map(), limits: new Map() };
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
  if (scope.scrollLeft !== undefined || scope.scrollTops.size || scope.limits.size) return false;
  scope.scrollLeft = position.left;
  for (const panel of position.panels) {
    const { id } = panel;
    if (!isCompactThreadSectionId(id)) continue;
    scope.scrollTops.set(id, panel.top);
    if (panel.limit && panel.limit > COMPACT_COLUMN_INITIAL_CARDS)
      scope.limits.set(id, panel.limit);
  }
  return true;
};

export type UseCompactColumnsBoardOptions = {
  viewRef: RefObject<HTMLElement | null>;
  scopeKey: string;
  sections: readonly CompactThreadSection[];
  folded: readonly CompactThreadSectionId[];
  scrollMemory: ScrollAnchorMemory;
  onViewport?: ReportScrollViewport;
  getRowId?: (row: Element) => string | undefined;
};

/**
 * Shared board controller for Columns mode across CompactRoomView and SpaceThreadsList:
 * owns per-column progressive card caps, reveals target cards on demand (for `End`/arrow
 * navigation and deep links), registers full open-column card order with keyboard navigation,
 * and preserves column state and horizontal scroll across List <-> Columns remounts.
 */
export const useCompactColumnsBoard = ({
  viewRef,
  scopeKey,
  sections,
  folded,
  scrollMemory,
  onViewport,
  getRowId,
}: UseCompactColumnsBoardOptions) => {
  const scopeState = getScopeColumnsMemory(scrollMemory, scopeKey);
  // Capture before scroll listeners or cap persistence can populate this scope.
  const [hadSavedColumnsOnMount] = useState(
    () =>
      scopeState.scrollLeft !== undefined ||
      scopeState.limits.size > 0 ||
      [...scopeState.scrollTops.values()].some((top) => top > 0)
  );
  const boardRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!board) return undefined;
    scopeState.rendered = true;
    board.scrollLeft = scopeState.scrollLeft ?? 0;
    const save = () => {
      scopeState.scrollLeft = board.scrollLeft;
    };
    board.addEventListener('scroll', save, { passive: true });
    return () => board.removeEventListener('scroll', save);
  }, [scopeState]);
  // Start each visit with a snapshot of the scope’s committed limits.
  const savedLimits = useMemo<ReadonlyMap<CompactThreadSectionId, number>>(
    () => new Map(scopeState.limits),
    [scopeState]
  );
  const [limitState, setLimitState] = useState({ savedLimits, limits: savedLimits });
  const limits = limitState.savedLimits === savedLimits ? limitState.limits : savedLimits;
  const pendingFocusRef = useRef<{ id: string; target?: CompactCardFocusTarget }>(undefined);

  const foldedSet = useMemo(() => new Set(folded), [folded]);
  const allOpenIds = useMemo(
    () => sections.flatMap((section) => (foldedSet.has(section.id) ? [] : section.rootIds)),
    [foldedSet, sections]
  );
  const visibleIds = useMemo(
    () => getVisibleColumnCardIds(sections, folded, limits),
    [folded, limits, sections]
  );
  const latestRef = useLatestRef({ sections, foldedSet, limits });
  const idOf = useMemo(() => rowIdToCardId(getRowId), [getRowId]);

  useLayoutEffect(() => {
    limits.forEach((limit, id) => {
      if (limit > (scopeState.limits.get(id) ?? COMPACT_COLUMN_INITIAL_CARDS)) {
        scopeState.limits.set(id, limit);
      }
    });
  }, [limits, scopeState]);

  const updateLimit = useCallback(
    (id: CompactThreadSectionId, getNext: (current: number) => number) => {
      setLimitState((prev) => {
        const base = prev.savedLimits === savedLimits ? prev.limits : savedLimits;
        const current = base.get(id) ?? COMPACT_COLUMN_INITIAL_CARDS;
        const next = getNext(current);
        if (next <= current) return prev;
        return { savedLimits, limits: new Map(base).set(id, next) };
      });
    },
    [savedLimits]
  );
  const showMore = useCallback(
    (id: CompactThreadSectionId) =>
      updateLimit(id, (current) => current + COMPACT_COLUMN_CARDS_STEP),
    [updateLimit]
  );

  const revealCard = useCallback(
    (cardId: string): boolean => {
      const { sections: currentSections, foldedSet: currentFolded } = latestRef.current;
      for (const section of currentSections) {
        if (currentFolded.has(section.id)) continue;
        const index = section.rootIds.indexOf(cardId);
        if (index < 0) continue;
        const needed =
          Math.ceil((index + 1) / COMPACT_COLUMN_CARDS_STEP) * COMPACT_COLUMN_CARDS_STEP;
        updateLimit(section.id, () => needed);
        return true;
      }
      return false;
    },
    [latestRef, updateLimit]
  );

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || typeof document === 'undefined') return undefined;
    const focus = (id: string | undefined, target?: CompactCardFocusTarget): boolean => {
      if (!id) return false;
      const existing = findCompactCard(view, id);
      if (existing) {
        pendingFocusRef.current = undefined;
        return focusCompactCardAt(existing, target, true);
      }
      if (!revealCard(id)) return false;
      pendingFocusRef.current = { id, target };
      return true;
    };
    const nav = { ids: allOpenIds, idOf, focus };
    compactCardNavigation.set(view, nav);

    const pending = pendingFocusRef.current;
    if (
      pending &&
      (!allOpenIds.includes(pending.id) ||
        focusCompactCardAt(findCompactCard(view, pending.id), pending.target, true))
    ) {
      pendingFocusRef.current = undefined;
    }

    return () => {
      if (compactCardNavigation.get(view) === nav) compactCardNavigation.delete(view);
    };
  }, [allOpenIds, idOf, revealCard, viewRef, visibleIds]);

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
        panels.push({ id, top: body.scrollTop, limit: latestRef.current.limits.get(id) });
        const rect = body.getBoundingClientRect();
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
  }, [getRowId, latestRef, onViewport, scopeState]);
  useLayoutEffect(() => {
    scheduleViewport.current?.();
  }, [folded, limits, sections, visibleIds]);

  const focusSnapshot = useCompactFocusRecovery({ viewRef, ids: allOpenIds, idOf });
  return {
    boardRef,
    focusSnapshot,
    hadSavedColumnsOnMount,
    limits,
    allOpenIds,
    visibleIds,
    scrollTops: scopeState.scrollTops,
    showMore,
    revealCard,
  };
};
