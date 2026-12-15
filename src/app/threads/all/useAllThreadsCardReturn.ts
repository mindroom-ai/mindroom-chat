import { type RefObject, useCallback, useLayoutEffect, useMemo } from 'react';
import { useStore } from 'jotai';
import { useLocation } from 'react-router-dom';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { phoneLayerOpenAtom } from '../../navigation/phoneNavDrawer';
import { overviewCardReturnAt } from '../../routes/historyStack';
import { openOverlay } from '../../shortcuts/shortcutDom';
import type { ReportScrollViewport } from '../../ui/scrollAnchorMemory';
import {
  findCompactCard,
  focusCompactCard,
  isActiveCompactCard,
  isCompactCardInView,
} from '../overview/compactCardKeys';

/** An explicit keyboard exit can give focus back without placing or scrolling the list. */
export function useAllThreadsCardReturn({
  hostRef,
  ids,
  settled,
  enabled,
  onViewport,
}: {
  hostRef: RefObject<HTMLElement | null>;
  ids: readonly string[];
  settled: boolean;
  enabled: boolean;
  onViewport?: ReportScrollViewport;
}): ReportScrollViewport | undefined {
  const mx = useMatrixClient();
  const store = useStore();
  const location = useLocation();
  // Keep reporting for this entry even after consuming the request, so consuming it doesn't
  // restart the scroll owner's effects. Recheck the live request when a report arrives.
  const request = useMemo(() => overviewCardReturnAt(mx, location), [mx, location]);
  const latest = useLatestRef({ enabled, settled });
  useLayoutEffect(() => {
    if (enabled && request && settled && !ids.includes(request.id)) request.finish();
  }, [enabled, ids, request, settled]);
  const report = useCallback<ReportScrollViewport>(
    (snapshot, departing) => {
      onViewport?.(snapshot, departing);
      if (
        departing ||
        !request ||
        !latest.current.enabled ||
        overviewCardReturnAt(mx, location) !== request
      )
        return;
      const view = hostRef.current?.querySelector<HTMLElement>('[data-space-threads-list]');
      if (!view) return;
      const { activeElement, body } = view.ownerDocument;
      if (activeElement !== body || store.get(phoneLayerOpenAtom) || openOverlay() !== 'none') {
        request.finish();
        return;
      }
      const card = findCompactCard(view, request.id);
      if (isActiveCompactCard(card, view) && isCompactCardInView(card, view)) {
        request.finish();
        focusCompactCard(card, { preventScroll: true });
      } else if (latest.current.settled) request.finish();
    },
    [hostRef, latest, location, mx, onViewport, request, store]
  );
  return request ? report : onViewport;
}
