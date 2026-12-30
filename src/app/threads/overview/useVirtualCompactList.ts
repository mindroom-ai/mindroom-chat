import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  compactCardNavigation,
  findCompactCard,
  focusCompactCardAt,
  type CompactCardFocusTarget,
} from './compactCardKeys';
import { rowIdToCardId } from './useCompactBodyCards';
import { useCompactBlocks } from './useCompactBlocks';

type VirtualListOptions = Parameters<typeof useCompactBlocks>[0] & {
  keyScope?: string;
};

export function useVirtualCompactList({ keyScope, ...options }: VirtualListOptions) {
  const { groups, scrollRef, contentRef, memory, roomId, target, getRowId } = options;
  const scope = keyScope ?? roomId;
  const ids = useMemo(() => groups.flatMap(({ rootIds }) => rootIds), [groups]);
  const rankedIds = options.estimateHeight === undefined ? undefined : ids;
  const committedIds = useRef(rankedIds);
  useLayoutEffect(() => {
    committedIds.current = rankedIds;
  }, [rankedIds]);
  const getRowIndex = useCallback((id: string) => {
    const index = committedIds.current?.indexOf(id) ?? -1;
    return index < 0 ? undefined : index;
  }, []);
  const idOf = useMemo(() => rowIdToCardId(getRowId), [getRowId]);
  const [intent, setIntent] = useState<{
    id: string;
    scope: string;
    from: Element | null;
    focusTarget?: CompactCardFocusTarget;
    at: readonly [number, number];
  }>();
  const pending = intent?.scope === scope && ids.includes(intent.id) ? intent : undefined;
  const blocks = useCompactBlocks({ ...options, target: target ?? pending?.id });

  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!view || typeof document === 'undefined') return undefined;
    const at = () => [view.scrollTop, blocks.progress.input] as const;
    const focus = (id: string | undefined, focusTarget?: CompactCardFocusTarget) => {
      if (!id) return false;
      if (focusCompactCardAt(findCompactCard(view, id), focusTarget)) setIntent(undefined);
      else {
        if (!document.activeElement || document.activeElement === document.body)
          view.focus({ preventScroll: true });
        setIntent({ id, scope, from: document.activeElement, focusTarget, at: at() });
      }
      return true;
    };
    compactCardNavigation.set(view, { ids, idOf, focus });
    const active = document.activeElement;
    const left = pending && at().every((now, i) => now !== pending.at[i]);
    if (intent && (!pending || left || (active !== pending.from && active !== document.body)))
      setIntent(undefined);
    else if (pending && !target && blocks.targetReady) {
      focusCompactCardAt(findCompactCard(view, pending.id), pending.focusTarget);
      blocks.progress.onWrite?.();
      setIntent(undefined);
    }
    return () => void compactCardNavigation.delete(view);
  }, [blocks.progress, blocks.targetReady, idOf, ids, intent, pending, scope, scrollRef, target]);

  const scrollAnchorProps = {
    memory,
    memoryKey: roomId,
    scrollRef,
    contentRef,
    progress: blocks.progress,
    getRowId,
    getRowIndex: rankedIds && getRowIndex,
  };
  return { ids, idOf, scrollAnchorProps, ...blocks };
}
