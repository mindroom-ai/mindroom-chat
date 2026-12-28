import { useLayoutEffect, useRef } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { PluginMessageGroupPlan } from './pluginMessageGroups';
import type { ThreadTurnFoldView } from './threadTurnFolds';

type RowMeasurementVirtualizer = {
  elementsCache: ReadonlyMap<VirtualItem['key'], Element>;
  resizeItem: Virtualizer<HTMLDivElement, Element>['resizeItem'];
};

const EMPTY_HIDDEN: ReadonlySet<string> = new Set();
const EMPTY_BREAKS: ThreadTurnFoldView['breaks'] = new Map();
const EMPTY_ANCHORS: PluginMessageGroupPlan['byAnchor'] = new Map();
const EMPTY_SNAPSHOT = {
  hiddenIds: EMPTY_HIDDEN,
  turnBreaks: EMPTY_BREAKS,
  pluginAnchors: EMPTY_ANCHORS,
  threadUnreadId: undefined as string | undefined,
};

export type TimelineRowMeasurementResetOptions = {
  virtualizer: RowMeasurementVirtualizer;
  events: readonly MatrixEvent[];
  estimate: (index: number) => number;
  indexOffset?: number;
  hiddenIds: ReadonlySet<string>;
  turnBreaks?: ThreadTurnFoldView['breaks'];
  pluginAnchors?: PluginMessageGroupPlan['byAnchor'];
  threadUnreadId?: string;
};

/**
 * Keeps virtualizer item sizes aligned with row visibility and offscreen fold/group transitions.
 * Hidden and revealed rows take a fresh estimate, including any inline Load Older control.
 * Offscreen turn-break and plugin-group anchors reset to their fresh estimate after visibility
 * transitions complete; mounted rows measure themselves.
 */
export const useTimelineRowMeasurementResets = ({
  virtualizer,
  events,
  estimate,
  indexOffset = 0,
  hiddenIds,
  turnBreaks = EMPTY_BREAKS,
  pluginAnchors = EMPTY_ANCHORS,
  threadUnreadId,
}: TimelineRowMeasurementResetOptions): void => {
  const estimateRef = useLatestRef(estimate);
  const previousRef = useRef(EMPTY_SNAPSHOT);

  useLayoutEffect(() => {
    const prev = previousRef.current;
    previousRef.current = { hiddenIds, turnBreaks, pluginAnchors, threadUnreadId };

    const checkHidden = hiddenIds.size > 0 || prev.hiddenIds.size > 0;
    const checkBreaks = turnBreaks.size > 0 || prev.turnBreaks.size > 0;
    const checkAnchors = pluginAnchors.size > 0 || prev.pluginAnchors.size > 0;
    const checkUnread = threadUnreadId !== prev.threadUnreadId;

    // Preserve visibility-first ordering: apply hidden/revealed transitions across all rows before
    // offscreen turn-break and plugin-anchor resets.
    if (checkHidden) {
      events.forEach((event, index) => {
        const id = event.getId();
        if (!id) return;
        const itemIndex = index + indexOffset;
        if (hiddenIds.has(id) || prev.hiddenIds.has(id))
          virtualizer.resizeItem(itemIndex, estimateRef.current(itemIndex));
      });
    }

    if (checkBreaks || checkAnchors || checkUnread) {
      events.forEach((event, index) => {
        const id = event.getId();
        if (!id || hiddenIds.has(id) || prev.hiddenIds.has(id)) return;
        const breakChanged = turnBreaks.get(id)?.open !== prev.turnBreaks.get(id)?.open;
        const prevAnchor = prev.pluginAnchors.get(id);
        const currAnchor = pluginAnchors.get(id);
        const anchorChanged =
          prevAnchor?.contentKey !== currAnchor?.contentKey ||
          prevAnchor?.Component !== currAnchor?.Component;
        // A row unmounted in this commit can still be in the cache, detached.
        const unreadChanged = checkUnread && (id === threadUnreadId || id === prev.threadUnreadId);
        if (
          (breakChanged || anchorChanged || unreadChanged) &&
          !virtualizer.elementsCache.get(id)?.isConnected
        ) {
          const itemIndex = index + indexOffset;
          virtualizer.resizeItem(itemIndex, estimateRef.current(itemIndex));
        }
      });
    }
  }, [
    virtualizer,
    events,
    hiddenIds,
    turnBreaks,
    pluginAnchors,
    threadUnreadId,
    indexOffset,
    estimateRef,
  ]);
};
