import type { VirtualItem } from '@tanstack/react-virtual';

export type SelectionRowKey = VirtualItem['key'];
type Key = SelectionRowKey;
export type SelectionList = {
  inner: HTMLDivElement;
  scroll: HTMLDivElement;
  keys: readonly Key[];
  minSelectableIndex: number;
  canLoadOlder?: boolean;
};
type ResolvedEndpoint = { key: Key; tileBoundary?: { node: Node; offset: number } };

export const tileKey = (list: SelectionList, node: Node | null): Key | undefined => {
  const index = (node as Element | null)?.getAttribute?.('data-index');
  return index != null && Number(index) >= list.minSelectableIndex
    ? list.keys[Number(index)]
    : undefined;
};

/** Text nodes, tile elements, and DOM boundaries between tiles can all be endpoints. */
export const resolveEndpoint = (
  list: SelectionList,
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

export const liveEndpoints = (
  list: SelectionList,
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
