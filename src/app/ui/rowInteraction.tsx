import { createContext, useCallback, useContext, useLayoutEffect, type ReactNode } from 'react';
import type { VirtualItem } from '@tanstack/react-virtual';

export type BeginRowInteraction = (key: VirtualItem['key']) => () => void;
const RowInteraction = createContext<(() => (() => void) | undefined) | undefined>(undefined);

export function RowInteractionScope({
  begin,
  rowKey,
  children,
}: {
  begin?: BeginRowInteraction;
  rowKey: VirtualItem['key'];
  children: ReactNode;
}) {
  const start = useCallback(() => begin?.(rowKey), [begin, rowKey]);
  return <RowInteraction value={begin ? start : undefined}>{children}</RowInteraction>;
}

/** A row-owned interactive layer, not a hover preview, temporarily owns the visible reply. */
export function useRowInteraction(active: boolean) {
  const begin = useContext(RowInteraction);
  useLayoutEffect(() => (active ? begin?.() : undefined), [active, begin]);
}
