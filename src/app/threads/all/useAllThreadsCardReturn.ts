import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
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
  isVisibleCompactCard,
} from '../overview/compactCardKeys';

/** An explicit keyboard exit can give focus back without placing or scrolling the list. */
export function useAllThreadsCardReturn({
  hostRef,
  ids,
  settled,
  enabled,
  isDiscoveryCurrent,
  onViewport,
}: {
  hostRef: RefObject<HTMLElement | null>;
  ids: readonly string[];
  settled: boolean;
  enabled: boolean;
  isDiscoveryCurrent: () => boolean;
  onViewport?: ReportScrollViewport;
}): ReportScrollViewport | undefined {
  const mx = useMatrixClient();
  const store = useStore();
  const location = useLocation();
  // Keep the report attached after this entry consumes its request to avoid resetting placement.
  const request = useMemo(() => overviewCardReturnAt(mx, location), [mx, location]);
  const latest = useLatestRef({ enabled, settled, location, request, isDiscoveryCurrent });
  const onViewportRef = useRef(onViewport);
  // A list unmounting in this commit must still report to the outgoing checkpoint.
  useLayoutEffect(() => {
    onViewportRef.current = onViewport;
  }, [onViewport]);
  useLayoutEffect(() => {
    if (enabled && request && settled && isDiscoveryCurrent() && !ids.includes(request.id))
      request.finish();
  }, [enabled, ids, isDiscoveryCurrent, request, settled]);
  const report = useCallback<ReportScrollViewport>(
    (snapshot, departing) => {
      onViewportRef.current?.(snapshot, departing);
      const { enabled, settled, location, request, isDiscoveryCurrent } = latest.current;
      if (
        departing ||
        !enabled ||
        !request ||
        !isDiscoveryCurrent() ||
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
      if (isVisibleCompactCard(card, view)) {
        request.finish();
        focusCompactCard(card, { preventScroll: true });
      } else if (settled) request.finish();
    },
    [hostRef, latest, mx, store]
  );
  return request || onViewport ? report : undefined;
}
