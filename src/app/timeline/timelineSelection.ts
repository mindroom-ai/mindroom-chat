import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Range } from '@tanstack/react-virtual';
import { TIMELINE_SELECTION_DRAG_ATTRIBUTE } from '../ui/styles/threadHeaderInset';
import { selectionEdgeScroll } from './timelineSelectionEdgeScroll';
import {
  liveEndpoints,
  resolveEndpoint,
  tileKey,
  type SelectionList,
  type SelectionRowKey as Key,
} from './timelineSelectionEndpoints';
import type { ItemRange } from './useVirtualPaginator';

/** Selection bounds and the base overscan are separate until a mouse drag bridges them. */
export const mergeSelectionIntoRange = (
  baseIndexes: number[],
  visible: Pick<Range, 'startIndex' | 'endIndex'>,
  pinned: ItemRange | undefined,
  dragging: boolean,
  minSelectableIndex: number
): number[] => {
  if (!pinned) return baseIndexes;
  const start = dragging ? Math.min(pinned.start, visible.startIndex) : pinned.start;
  const end = dragging ? Math.max(pinned.end, visible.endIndex + 1) : pinned.end;
  const indexes = new Set(baseIndexes);
  for (let index = Math.max(minSelectableIndex, start); index < end; index += 1) indexes.add(index);
  return Array.from(indexes).sort((a, b) => a - b);
};

type Endpoints = { anchor: Key; focus: Key };
type Drag = {
  anchor: Key;
  extending: boolean;
  shiftCaret?: { node: Node; offset: number; target: Key };
};
type CommittedList = SelectionList & { viewKey: string; indexes: ReadonlyMap<Key, number> };

const mountedEdgeTile = (list: SelectionList, atEnd: boolean) => {
  const { inner } = list;
  for (
    let element = atEnd ? inner.lastElementChild : inner.firstElementChild;
    element;
    element = atEnd ? element.previousElementSibling : element.nextElementSibling
  ) {
    const key = tileKey(list, element);
    if (key !== undefined)
      return { element, key, index: Number(element.getAttribute('data-index')) };
  }
  return undefined;
};

const overlayEdge = (
  list: SelectionList,
  selection: Selection,
  { anchor, focus, backwards }: NonNullable<ReturnType<typeof liveEndpoints>>
) => {
  if (selection.isCollapsed || (anchor === undefined) === (focus === undefined)) return undefined;
  const outsideAnchor = anchor === undefined;
  const atEnd = outsideAnchor ? backwards : !backwards;
  const tile = mountedEdgeTile(list, atEnd);
  if (!tile) return undefined;
  const offset = atEnd ? tile.element.childNodes.length : 0;
  const range = selection.getRangeAt(0);
  if (range.comparePoint(tile.element, offset) !== 0) return undefined;
  // comparePoint includes the endpoints, but clamping here would collapse the selection.
  const insideNode = atEnd ? range.startContainer : range.endContainer;
  const insideOffset = atEnd ? range.startOffset : range.endOffset;
  if (insideNode === tile.element && insideOffset === offset) return undefined;
  return { ...tile, atEnd, outsideAnchor, offset };
};

const clampOverlayEndpoint = (
  list: SelectionList,
  selection: Selection | null,
  clampVirtualOutside = false
) => {
  if (!selection?.anchorNode || !selection.focusNode) return;
  const endpoints = liveEndpoints(list, selection);
  const edge = endpoints && overlayEdge(list, selection, endpoints);
  if (!edge) return;
  const hasUnmountedBeyond = edge.atEnd
    ? edge.index < list.keys.length - 1
    : edge.index > list.minSelectableIndex || Boolean(list.canLoadOlder);
  const outsideNode = edge.outsideAnchor ? selection.anchorNode : selection.focusNode;
  // Preserve readable overlay text unless rows may be inserted or scroll can unmount the endpoint.
  if (!hasUnmountedBeyond && !(clampVirtualOutside && list.inner.contains(outsideNode))) return;
  // Leave the inside endpoint and direction intact. New siblings must fall outside the range.
  const { element, offset, outsideAnchor } = edge;
  if (outsideAnchor) {
    selection.setBaseAndExtent(element, offset, selection.focusNode, selection.focusOffset);
  } else {
    selection.setBaseAndExtent(selection.anchorNode, selection.anchorOffset, element, offset);
  }
};

const stabilizeBoundaries = (list: SelectionList, selection: Selection | null) => {
  if (selection?.anchorNode === list.inner || selection?.focusNode === list.inner) {
    liveEndpoints(list, selection, true);
  }
};

const selectionPins = (
  list: SelectionList,
  drag: Drag | undefined,
  selection = list.inner.ownerDocument.getSelection()
) => {
  const endpoints = liveEndpoints(list, selection);
  const { anchor, focus } = endpoints ?? {};
  // An endpoint outside the selectable tiles only pins the mounted rows it crosses.
  const edgeKey = selection && endpoints ? overlayEdge(list, selection, endpoints)?.key : undefined;
  const anchorKey = anchor ?? edgeKey;
  const focusKey = focus ?? edgeKey;
  // Pointerdown precedes the browser's new caret. Keep an unrelated selection pinned as-is
  // (a control can leave it intact), but do not bridge it to the newly pressed row.
  if (
    drag &&
    (anchor === drag.anchor || drag.extending || (anchor === undefined && focus === undefined))
  ) {
    return { pinned: { anchor: drag.anchor, focus: focusKey ?? drag.anchor }, dragging: true };
  }
  const pinned =
    anchorKey !== undefined && focusKey !== undefined
      ? { anchor: anchorKey, focus: focusKey }
      : undefined;
  return { pinned, dragging: false };
};

const resolveBounds = (
  indexes: ReadonlyMap<Key, number>,
  pinned: Endpoints | undefined
): ItemRange | undefined => {
  if (!pinned) return undefined;
  const anchor = indexes.get(pinned.anchor);
  const focus = indexes.get(pinned.focus);
  if (anchor === undefined || focus === undefined) return undefined;
  return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) + 1 };
};

/** Keep the browser's own Selection alive, without changing how it selects or copies text. */
export const useTimelineSelectionRange = ({
  innerRef,
  getScrollElement,
  viewKey,
  count,
  getItemKey,
  minSelectableIndex,
  canLoadOlder = false,
}: {
  innerRef: RefObject<HTMLDivElement | null>;
  getScrollElement: () => HTMLDivElement | null;
  viewKey: string;
  count: number;
  getItemKey: (index: number) => Key;
  minSelectableIndex: number;
  canLoadOlder?: boolean;
}) => {
  const keys = useMemo(
    () => Array.from({ length: count }, (_, i) => getItemKey(i)),
    [count, getItemKey]
  );
  const indexes = useMemo(() => new Map(keys.map((key, index) => [key, index])), [keys]);
  const committed = useRef<CommittedList>(undefined);
  const drag = useRef<Drag>(undefined);
  const listener = useRef<{
    scroll: HTMLDivElement;
    wake: () => void;
    stop: () => void;
    dispose: () => void;
  }>(undefined);
  const [revision, bump] = useState(0);
  const reported = useRef<{ pinned?: Endpoints; dragging: boolean; selected?: boolean }>({
    dragging: false,
  });
  const report = useCallback(() => {
    const list = committed.current;
    const selection = list?.inner.ownerDocument.getSelection() ?? null;
    if (list) stabilizeBoundaries(list, selection);
    const { pinned, dragging } = list
      ? selectionPins(list, drag.current, selection)
      : { dragging: false };
    const prev = reported.current;
    // Showing and collapsing a range inside the same tile can leave both pins unchanged.
    const selected = !!pinned && selection?.isCollapsed === false;
    if (
      pinned?.anchor === prev.pinned?.anchor &&
      pinned?.focus === prev.pinned?.focus &&
      dragging === prev.dragging &&
      selected === (prev.selected ?? false)
    )
      return;
    reported.current = { pinned, dragging, selected };
    bump((value) => value + 1);
  }, []);

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    const inner = innerRef.current;
    const doc = inner?.ownerDocument;
    const win = doc?.defaultView;
    const previous = committed.current;
    if (viewKey !== previous?.viewKey || inner !== previous.inner || scroll !== previous.scroll) {
      drag.current = undefined;
      listener.current?.stop();
    }
    committed.current =
      scroll && inner && win
        ? { scroll, inner, viewKey, keys, indexes, minSelectableIndex, canLoadOlder }
        : undefined;
    if (scroll === listener.current?.scroll) {
      if (drag.current !== undefined && keys !== previous?.keys) listener.current.wake();
      return;
    }
    listener.current?.dispose();
    listener.current = undefined;
    if (!scroll || !doc || !win) return;
    const assist = selectionEdgeScroll(scroll, win, () => {
      const list = committed.current;
      const active = drag.current;
      const selection = doc.getSelection();
      if (!list || !active || !selection || selection.isCollapsed) return undefined;
      if (liveEndpoints(list, selection)?.anchor !== active.anchor) return undefined;
      return {
        inner: list.inner,
        selection,
        resolveRowKey: (node, offset) => resolveEndpoint(list, node, offset)?.key,
      };
    });
    const begin = (event: PointerEvent) => {
      const list = committed.current;
      if (
        !list ||
        event.button !== 0 ||
        event.pointerType !== 'mouse' ||
        !(event.target instanceof win.Node)
      )
        return;
      if (event.target === list.inner || !list.inner.contains(event.target)) return;
      const clicked = resolveEndpoint(list, event.target)?.key;
      if (clicked === undefined) return;
      const selection = event.shiftKey ? doc.getSelection() : null;
      const extending = liveEndpoints(list, selection, true)?.anchor;
      const shiftCaret =
        extending !== undefined &&
        extending !== clicked &&
        selection?.isCollapsed &&
        selection.anchorNode
          ? { node: selection.anchorNode, offset: selection.anchorOffset, target: clicked }
          : undefined;
      drag.current = {
        anchor: extending ?? clicked,
        extending: extending !== undefined,
        shiftCaret,
      };
      scroll.setAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE, '');
      report();
    };
    const stop = () => {
      assist.stop();
      scroll.removeAttribute(TIMELINE_SELECTION_DRAG_ATTRIBUTE);
    };
    const end = () => {
      stop();
      if (drag.current === undefined) return;
      drag.current = undefined;
      report();
    };
    const release = () => {
      const list = committed.current;
      const active = drag.current;
      const shiftCaret = active?.shiftCaret;
      const selection = active ? doc.getSelection() : null;
      // WebKit can move a scrolled-away caret to the Shift-click target instead of extending
      // it. Keep the browser's new caret as the focus, but restore the original native anchor.
      if (
        list &&
        active &&
        shiftCaret &&
        selection?.isCollapsed &&
        selection.focusNode &&
        resolveEndpoint(list, selection.focusNode, selection.focusOffset)?.key ===
          shiftCaret.target &&
        resolveEndpoint(list, shiftCaret.node, shiftCaret.offset)?.key === active.anchor
      ) {
        selection.setBaseAndExtent(
          shiftCaret.node,
          shiftCaret.offset,
          selection.focusNode,
          selection.focusOffset
        );
      }
      if (list && active) clampOverlayEndpoint(list, selection, false);
      end();
    };
    const controller = new win.AbortController();
    const { signal } = controller;
    const capture = { capture: true, signal };
    scroll.addEventListener('pointerdown', begin, capture);
    win.addEventListener(
      'pointermove',
      (event) => {
        if (drag.current === undefined) return;
        if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
          end();
          return;
        }
        assist.move(event);
      },
      capture
    );
    // Capture runs before virtual-core's scroll listener can mount new siblings at a boundary.
    scroll.addEventListener(
      'scroll',
      () => {
        const list = committed.current;
        if (!list) return;
        const selection = doc.getSelection();
        stabilizeBoundaries(list, selection);
        if (drag.current === undefined) clampOverlayEndpoint(list, selection, true);
      },
      { ...capture, passive: true }
    );
    doc.addEventListener('selectionchange', report, { signal });
    win.addEventListener('pointerup', release, capture);
    for (const type of ['pointercancel', 'dragstart']) win.addEventListener(type, end, capture);
    win.addEventListener('blur', end, { signal });
    listener.current = {
      scroll,
      wake: assist.wake,
      stop,
      dispose: () => {
        stop();
        controller.abort();
      },
    };
  });
  useLayoutEffect(
    () => () => {
      listener.current?.dispose();
      listener.current = undefined;
      committed.current = undefined;
      drag.current = undefined;
    },
    []
  );

  const mergeRange = useCallback(
    (base: number[], range: Range) => {
      // Selectionchange is asynchronous. A wheel scroll can request indexes even before that
      // event fires. DOM indices still address the committed keys, not this render's new rows.
      void revision;
      const list = committed.current;
      if (!list || list.viewKey !== viewKey) return base;
      const { pinned, dragging } = selectionPins(list, drag.current);
      return mergeSelectionIntoRange(
        base,
        range,
        resolveBounds(indexes, pinned),
        dragging,
        minSelectableIndex
      );
    },
    [indexes, minSelectableIndex, revision, viewKey]
  );
  const getPinnedSelectionRange = useCallback((purpose: 'retention' | 'reading' = 'retention') => {
    const list = committed.current;
    if (!list) return undefined;
    const selection = list.inner.ownerDocument.getSelection();
    if (purpose === 'reading' && selection?.isCollapsed !== false) return undefined;
    const { pinned } = selectionPins(
      list,
      purpose === 'retention' ? drag.current : undefined,
      selection
    );
    return resolveBounds(list.indexes, pinned);
  }, []);
  const isSelectionDragging = useCallback(() => drag.current !== undefined, []);
  return { mergeRange, getPinnedSelectionRange, isSelectionDragging };
};
