import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Range, VirtualItem } from '@tanstack/react-virtual';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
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

type Key = VirtualItem['key'];
type Endpoints = { anchor: Key; focus: Key };
type Drag = { anchor: Key; extending: boolean };
type ResolvedEndpoint = { key: Key; tileBoundary?: { node: Node; offset: number } };
type CommittedList = {
  inner: HTMLDivElement;
  scroll: HTMLDivElement;
  viewKey: string;
  keys: readonly Key[];
  indexes: ReadonlyMap<Key, number>;
  minSelectableIndex: number;
};

const tileKey = (list: CommittedList, node: Node | null): Key | undefined => {
  const index = (node as Element | null)?.getAttribute?.('data-index');
  return index != null && Number(index) >= list.minSelectableIndex
    ? list.keys[Number(index)]
    : undefined;
};

/** Text nodes, tile elements, and DOM boundaries between tiles can all be endpoints. */
const resolveEndpoint = (
  list: CommittedList,
  node: Node | null,
  offset = 0,
  atEnd = false
): ResolvedEndpoint | undefined => {
  const { inner, scroll } = list;
  if (!node || !scroll.contains(node)) return undefined;
  if (node.contains(inner)) {
    const { childNodes } = inner;
    if (node !== inner) {
      // The boundary is on a wrapper further up the scroll content.
      const branch = Array.from(node.childNodes).findIndex((child) => child.contains(inner));
      offset = offset > branch ? childNodes.length : 0;
    }
    const findTile = (before: boolean): ResolvedEndpoint | undefined => {
      let equivalent = node === inner;
      for (
        let i = before ? offset - 1 : offset;
        i >= 0 && i < childNodes.length;
        i += before ? -1 : 1
      ) {
        const child = childNodes.item(i);
        const key = tileKey(list, child);
        if (key !== undefined) {
          const tileBoundary = equivalent
            ? { node: child, offset: before ? child.childNodes.length : 0 }
            : undefined;
          return { key, tileBoundary };
        }
        // Empty sentinels can be skipped, but don't move an endpoint past a control's text.
        equivalent &&= child.textContent === '';
      }
      return undefined;
    };
    return findTile(atEnd) ?? findTile(!atEnd);
  }
  let element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!inner.contains(element) || element?.closest('[data-slate-editor]')) return undefined;
  while (element && element.parentElement !== inner) element = element.parentElement;
  const key = tileKey(list, element);
  return key === undefined ? undefined : { key };
};

const liveEndpoints = (
  list: CommittedList,
  selection: Selection | null,
  stabilizeBoundaries = false
) => {
  if (!selection?.rangeCount) return undefined;
  const { anchorNode, focusNode, anchorOffset, focusOffset, isCollapsed } = selection;
  const bound = selection.getRangeAt(0);
  const backwards =
    !isCollapsed && bound.endContainer === anchorNode && bound.endOffset === anchorOffset;
  const nativeAnchor = resolveEndpoint(list, anchorNode, anchorOffset, backwards);
  const nativeFocus = resolveEndpoint(list, focusNode, focusOffset, !isCollapsed && !backwards);

  // A boundary on the list itself stays before siblings inserted at its child offset.
  // Move it inside the selected tile before React can insert rows there, without reversing it.
  if (
    stabilizeBoundaries &&
    anchorNode &&
    focusNode &&
    (nativeAnchor?.tileBoundary || nativeFocus?.tileBoundary)
  ) {
    selection.setBaseAndExtent(
      nativeAnchor?.tileBoundary?.node ?? anchorNode,
      nativeAnchor?.tileBoundary?.offset ?? anchorOffset,
      nativeFocus?.tileBoundary?.node ?? focusNode,
      nativeFocus?.tileBoundary?.offset ?? focusOffset
    );
  }
  return { anchor: nativeAnchor?.key, focus: nativeFocus?.key, backwards };
};

const selectionPins = (
  list: CommittedList,
  drag: Drag | undefined,
  stabilizeBoundaries = false
) => {
  const { inner, keys, minSelectableIndex } = list;
  const selection = inner.ownerDocument.getSelection();
  const { anchor, focus, backwards } = liveEndpoints(list, selection, stabilizeBoundaries) ?? {};
  let edgeKey: Key | undefined;
  if (selection && !selection.isCollapsed && (anchor === undefined) !== (focus === undefined)) {
    // An endpoint in the sticky banner or footer can leave a range crossing the list edge.
    // Pin to the logical edge of the rows, not the currently mounted edge or the overlay itself.
    const atEnd = anchor === undefined ? backwards : !backwards;
    if (selection.getRangeAt(0).comparePoint(inner, atEnd ? inner.childNodes.length : 0) === 0) {
      edgeKey = atEnd ? keys.at(-1) : keys[minSelectableIndex];
    }
  }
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

const extendSelectionAtPoint = (
  list: CommittedList,
  selection: Selection,
  x: number,
  y: number
) => {
  const doc = list.inner.ownerDocument;
  const hit = doc.elementFromPoint(x, y);
  // A hit on padding can make WebKit return a caret in a distant, pinned row.
  if (!list.inner.contains(hit) || hit === list.inner) return;
  const hitKey = resolveEndpoint(list, hit)?.key;
  if (hitKey === undefined) return;
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? undefined : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset ?? 0;
  if (
    node &&
    node !== list.inner &&
    list.inner.contains(node) &&
    resolveEndpoint(list, node, offset)?.key === hitKey &&
    (node !== selection.focusNode || offset !== selection.focusOffset)
  ) {
    selection.extend(node, offset);
  }
};

/** The sticky header and composer put the readable edges inside the native scrollport. */
const selectionEdgeScroll = (
  scroll: HTMLElement,
  win: Window,
  readDrag: () => { list: CommittedList; selection: Selection } | undefined
) => {
  const edge = 24;
  let pending: number | undefined;
  let x = 0;
  let y = 0;
  let previousTop: number | undefined;
  const stop = () => {
    if (pending !== undefined) win.cancelAnimationFrame(pending);
    pending = undefined;
    previousTop = undefined;
  };
  const tick = () => {
    pending = undefined;
    const active = readDrag();
    if (!active) return stop();
    const rect = scroll.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return stop();
    const { top, bottom } = readableScrollBounds(scroll);
    if (bottom - top < edge * 2) return stop();
    const offset = Math.max(0, y - bottom + edge) - Math.max(0, top + edge - y);
    const delta = Math.max(-edge, Math.min(edge, offset)) * 0.75;
    if (!delta) return stop();
    const current = scroll.scrollTop;
    const rows = active.list.inner.getBoundingClientRect();
    const pointerY = Math.max(top + 1, Math.min(y, bottom - 1));
    if (previousTop === current) {
      // The previous scroll has landed and the virtualizer has mounted the rows under the
      // pointer.
      const firstY = Math.max(top, rows.top) + 1;
      const lastY = Math.min(bottom, rows.bottom) - 1;
      if (firstY <= lastY) {
        extendSelectionAtPoint(
          active.list,
          active.selection,
          x,
          Math.max(firstY, Math.min(pointerY, lastY))
        );
      }
    }
    // Stop at the end of the rows, not the far edge of the scroller's empty padding.
    // Scrolling the list past a stationary pointer can make WebKit snap the focus back.
    const remaining = delta > 0 ? rows.bottom - 1 - pointerY : pointerY - rows.top - 1;
    const step = Math.sign(delta) * Math.min(Math.abs(delta), Math.max(0, remaining));
    const next = Math.max(0, Math.min(current + step, scroll.scrollHeight - scroll.clientHeight));
    if (next === current) return stop();
    // Do not add to any native autoscroll already moving the viewport.
    if (previousTop === undefined || current === previousTop) {
      scroll.scrollTop = next;
      if (scroll.scrollTop === current) return stop();
    }
    previousTop = scroll.scrollTop;
    pending = win.requestAnimationFrame(tick);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || !(event.buttons & 1)) return stop();
    x = event.clientX;
    y = event.clientY;
    pending ??= win.requestAnimationFrame(tick);
  };
  return { move, stop };
};

/** Keep the browser's own Selection alive, without changing how it selects or copies text. */
export const useTimelineSelectionRange = ({
  innerRef,
  getScrollElement,
  viewKey,
  count,
  getItemKey,
  minSelectableIndex,
}: {
  innerRef: RefObject<HTMLDivElement | null>;
  getScrollElement: () => HTMLDivElement | null;
  viewKey: string;
  count: number;
  getItemKey: (index: number) => Key;
  minSelectableIndex: number;
}) => {
  const keys = useMemo(
    () => Array.from({ length: count }, (_, i) => getItemKey(i)),
    [count, getItemKey]
  );
  const indexes = useMemo(() => new Map(keys.map((key, index) => [key, index])), [keys]);
  const committed = useRef<CommittedList>(undefined);
  const drag = useRef<Drag>(undefined);
  const listener = useRef<{ scroll: HTMLDivElement; dispose: () => void }>(undefined);
  const [revision, bump] = useState(0);
  const reported = useRef<{ pinned?: Endpoints; dragging: boolean }>({ dragging: false });
  const report = useCallback(() => {
    const list = committed.current;
    const { pinned, dragging } = list
      ? selectionPins(list, drag.current, true)
      : { dragging: false };
    const prev = reported.current;
    if (
      pinned?.anchor === prev.pinned?.anchor &&
      pinned?.focus === prev.pinned?.focus &&
      dragging === prev.dragging
    )
      return;
    reported.current = { pinned, dragging };
    bump((value) => value + 1);
  }, []);

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    const inner = innerRef.current;
    const doc = inner?.ownerDocument;
    const win = doc?.defaultView;
    const previous = committed.current;
    if (viewKey !== previous?.viewKey || inner !== previous.inner || scroll !== previous.scroll)
      drag.current = undefined;
    committed.current =
      scroll && inner && win
        ? { scroll, inner, viewKey, keys, indexes, minSelectableIndex }
        : undefined;
    if (scroll === listener.current?.scroll) return;
    listener.current?.dispose();
    listener.current = undefined;
    if (!scroll || !doc || !win) return;
    const assist = selectionEdgeScroll(scroll, win, () => {
      const list = committed.current;
      const active = drag.current;
      const selection = doc.getSelection();
      if (!list || !active || !selection || selection.isCollapsed) return undefined;
      if (liveEndpoints(list, selection)?.anchor !== active.anchor) return undefined;
      return { list, selection };
    });
    let shiftCaret: { node: Node; offset: number; target: Key } | undefined;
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
      drag.current = { anchor: extending ?? clicked, extending: extending !== undefined };
      shiftCaret =
        extending !== undefined &&
        extending !== clicked &&
        selection?.isCollapsed &&
        selection.anchorNode
          ? { node: selection.anchorNode, offset: selection.anchorOffset, target: clicked }
          : undefined;
      report();
    };
    const end = () => {
      assist.stop();
      shiftCaret = undefined;
      if (drag.current === undefined) return;
      drag.current = undefined;
      report();
    };
    const release = () => {
      const list = committed.current;
      const selection = shiftCaret && doc.getSelection();
      // WebKit can move a scrolled-away caret to the Shift-click target instead of extending
      // it. Keep the browser's new caret as the focus, but restore the original native anchor.
      if (
        list &&
        drag.current &&
        shiftCaret &&
        selection?.isCollapsed &&
        selection.focusNode &&
        resolveEndpoint(list, selection.focusNode, selection.focusOffset)?.key ===
          shiftCaret.target &&
        resolveEndpoint(list, shiftCaret.node, shiftCaret.offset)?.key === drag.current.anchor
      ) {
        selection.setBaseAndExtent(
          shiftCaret.node,
          shiftCaret.offset,
          selection.focusNode,
          selection.focusOffset
        );
      }
      end();
    };
    const controller = new win.AbortController();
    const { signal } = controller;
    const capture = { capture: true, signal };
    scroll.addEventListener('pointerdown', begin, capture);
    win.addEventListener(
      'pointermove',
      (event) => {
        if (drag.current !== undefined) assist.move(event);
      },
      capture
    );
    doc.addEventListener('selectionchange', report, { signal });
    win.addEventListener('pointerup', release, capture);
    for (const type of ['pointercancel', 'dragstart']) win.addEventListener(type, end, capture);
    win.addEventListener('blur', end, { signal });
    listener.current = {
      scroll,
      dispose: () => {
        assist.stop();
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
      const { pinned, dragging } = selectionPins(list, drag.current, true);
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
  const getPinnedSelectionRange = useCallback(() => {
    const list = committed.current;
    return list && resolveBounds(list.indexes, selectionPins(list, drag.current).pinned);
  }, []);
  return { mergeRange, getPinnedSelectionRange };
};
