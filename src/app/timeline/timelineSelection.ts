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
  dragAnchor: Key | undefined,
  stabilizeBoundaries = false
): Endpoints | undefined => {
  const selection = list.inner.ownerDocument.getSelection();
  if (!selection?.rangeCount) {
    return dragAnchor === undefined ? undefined : { anchor: dragAnchor, focus: dragAnchor };
  }
  const { anchorNode, focusNode, anchorOffset, focusOffset, isCollapsed } = selection;
  const bound = selection.getRangeAt(0);
  const backwards =
    !isCollapsed && bound.endContainer === anchorNode && bound.endOffset === anchorOffset;
  const nativeAnchor = resolveEndpoint(list, anchorNode, anchorOffset, backwards);
  const nativeFocus = resolveEndpoint(list, focusNode, focusOffset, !isCollapsed && !backwards);
  const anchor = dragAnchor ?? nativeAnchor?.key;
  const focus = nativeFocus?.key;
  if (anchor === undefined || (focus === undefined && dragAnchor === undefined)) return undefined;

  // A boundary on the list itself stays before siblings inserted at its child offset.
  // Move it inside the selected tile before React can insert rows there, without reversing it.
  if (
    stabilizeBoundaries &&
    anchorNode &&
    focusNode &&
    nativeAnchor &&
    nativeFocus &&
    (nativeAnchor.tileBoundary || nativeFocus.tileBoundary)
  ) {
    selection.setBaseAndExtent(
      nativeAnchor.tileBoundary?.node ?? anchorNode,
      nativeAnchor.tileBoundary?.offset ?? anchorOffset,
      nativeFocus.tileBoundary?.node ?? focusNode,
      nativeFocus.tileBoundary?.offset ?? focusOffset
    );
  }
  return { anchor, focus: focus ?? anchor };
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

/** The sticky header and composer put the readable edges inside the native scrollport. */
const selectionEdgeScroll = (scroll: HTMLElement, win: Window, isSelecting: () => boolean) => {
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
    if (!isSelecting()) return stop();
    const rect = scroll.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return stop();
    const { top, bottom } = readableScrollBounds(scroll);
    if (bottom - top < edge * 2) return stop();
    const offset = Math.max(0, y - bottom + edge) - Math.max(0, top + edge - y);
    const delta = Math.max(-edge, Math.min(edge, offset)) * 0.75;
    const current = scroll.scrollTop;
    const next = Math.max(0, Math.min(current + delta, scroll.scrollHeight - scroll.clientHeight));
    if (!delta || next === current) return stop();
    // Do not add to any native autoscroll already moving the viewport.
    if (previousTop === undefined || current === previousTop) scroll.scrollTop = next;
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
  const drag = useRef<Key>(undefined);
  const listener = useRef<{ scroll: HTMLDivElement; dispose: () => void }>(undefined);
  const [revision, bump] = useState(0);
  const reported = useRef<{ pinned?: Endpoints; dragging: boolean }>({ dragging: false });
  const report = useCallback(() => {
    const list = committed.current;
    const pinned = list && liveEndpoints(list, drag.current, true);
    const dragging = drag.current !== undefined;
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
    const assist = selectionEdgeScroll(
      scroll,
      win,
      () => drag.current !== undefined && doc.getSelection()?.isCollapsed === false
    );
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
      const extending = event.shiftKey ? liveEndpoints(list, drag.current)?.anchor : undefined;
      drag.current = extending ?? clicked;
      const selection =
        extending !== undefined && extending !== clicked ? doc.getSelection() : null;
      shiftCaret =
        selection?.isCollapsed && selection.anchorNode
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
        drag.current !== undefined &&
        shiftCaret &&
        selection?.isCollapsed &&
        selection.focusNode &&
        resolveEndpoint(list, selection.focusNode, selection.focusOffset)?.key ===
          shiftCaret.target &&
        resolveEndpoint(list, shiftCaret.node, shiftCaret.offset)?.key === drag.current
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
      const pinned = resolveBounds(indexes, liveEndpoints(list, drag.current, true));
      return mergeSelectionIntoRange(
        base,
        range,
        pinned,
        drag.current !== undefined,
        minSelectableIndex
      );
    },
    [indexes, minSelectableIndex, revision, viewKey]
  );
  const getPinnedSelectionRange = useCallback(() => {
    const list = committed.current;
    return list && resolveBounds(list.indexes, liveEndpoints(list, drag.current));
  }, []);
  return { mergeRange, getPinnedSelectionRange };
};
