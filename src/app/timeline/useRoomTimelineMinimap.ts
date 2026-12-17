import { RefObject, useCallback, useEffect, useMemo, useState } from 'react';
import { MatrixEvent } from 'matrix-js-sdk';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useTimelineMinimapInView } from './TimelineMinimap';
import { TimelineMinimapItem, deriveTimelineMinimapItems } from './timelineMinimapViewModel';
import type { AttachmentSendRows } from './attachmentSendRows';
import type { OpenRoomEventHandler } from './roomEventOpenController';

type RoomTimelineMinimapOptions = {
  threadEvents: readonly MatrixEvent[];
  attachmentSends: AttachmentSendRows;
  getRowContent: (event: MatrixEvent) => Record<string, unknown>;
  isHidden: (event: MatrixEvent) => boolean;
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  handleOpenEvent: OpenRoomEventHandler;
};

export const useRoomTimelineMinimap = ({
  threadEvents,
  attachmentSends,
  getRowContent,
  isHidden,
  scrollRef,
  contentRef,
  handleOpenEvent,
}: RoomTimelineMinimapOptions) => {
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>());
  // Fine-pointer only (like the reference implementation): touch devices
  // never see the minimap, so skip deriving items and tracking scroll there.
  const [minimapPointerFine, setMinimapPointerFine] = useState(
    () => typeof window !== 'undefined' && (window.matchMedia?.('(pointer: fine)').matches ?? false)
  );
  useEffect(() => {
    const queryList =
      typeof window === 'undefined' ? undefined : window.matchMedia?.('(pointer: fine)');
    if (!queryList) return undefined;
    const handleChange = () => setMinimapPointerFine(queryList.matches);
    queryList.addEventListener('change', handleChange);
    return () => queryList.removeEventListener('change', handleChange);
  }, []);
  // Only a thread shows the minimap: a room timeline passes no thread events.
  const minimapEnabled = minimapPointerFine && threadEvents.length > 0;
  const trustVersion = useAgentTrustVersion();
  const minimapItems = useMemo(() => {
    // A data revision also invalidates the row lookup when an SDK event is redacted in place.
    void [trustVersion, getRowContent];
    return minimapEnabled
      ? deriveTimelineMinimapItems(threadEvents, attachmentSends, isHidden)
      : [];
  }, [minimapEnabled, threadEvents, trustVersion, attachmentSends, getRowContent, isHidden]);
  useTimelineMinimapInView(scrollRef, contentRef, minimapItems, minimapStripMap, minimapEnabled);
  const handleMinimapSelect = useCallback(
    (item: TimelineMinimapItem) => {
      void handleOpenEvent(item.id, false);
    },
    [handleOpenEvent]
  );
  const handleMinimapScrub = useCallback(
    (item: TimelineMinimapItem) => {
      void handleOpenEvent(item.id, false, undefined, {
        behavior: 'instant',
        stopInView: false,
        updateFocus: false,
      });
    },
    [handleOpenEvent]
  );

  return { minimapStripMap, minimapItems, getRowContent, handleMinimapSelect, handleMinimapScrub };
};
