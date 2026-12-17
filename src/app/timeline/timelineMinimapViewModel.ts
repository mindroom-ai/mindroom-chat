import { EventType, type MatrixEvent } from 'matrix-js-sdk';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isTrustedAgentSender } from '../matrix/protocol/untrustedContent';
import { matchesEnum } from '../lib/matchesEnum';
import type { AttachmentSendRows } from './attachmentSendRows';

export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_MAX_SLOTS = 44;
export const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = 'calc(100vh - 18rem)';

export type TimelineMinimapItem = {
  /** Event ID of the non-agent message the stripe points at. */
  id: string;
  /** The drawn message's body, which can belong to its grouped caption. */
  bodyEvent: MatrixEvent;
};

export const resolveTimelineMinimapSlotCount = (itemCount: number): number =>
  Math.max(0, Math.min(itemCount, TIMELINE_MINIMAP_MAX_SLOTS));

export const resolveTimelineMinimapSlotIndex = (
  itemIndex: number,
  itemCount: number,
  slotCount: number
): number => {
  if (itemCount <= 1 || slotCount <= 1) {
    return 0;
  }
  const clampedIndex = Math.max(0, Math.min(itemIndex, itemCount - 1));
  if (slotCount >= itemCount) {
    return clampedIndex;
  }
  return Math.round((clampedIndex * (slotCount - 1)) / (itemCount - 1));
};

export const resolveTimelineMinimapHeightStyle = (itemCount: number): string => {
  const slotCount = resolveTimelineMinimapSlotCount(itemCount);
  const naturalHeight = Math.max(1, (slotCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
};

export const resolveTimelineMinimapTopPercent = (index: number, itemCount: number): number => {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
};

export const resolveTimelineMinimapIndexFromPointer = (input: {
  itemCount: number;
  railTop: number;
  railHeight: number;
  pointerY: number;
}): number | null => {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
};

/** One stripe per visible non-agent message, without resolving any preview bodies. */
export const deriveTimelineMinimapItems = (
  loadedEvents: readonly MatrixEvent[],
  attachmentSends: AttachmentSendRows,
  isHidden: (event: MatrixEvent) => boolean
): TimelineMinimapItem[] => {
  const items: TimelineMinimapItem[] = [];
  for (const event of loadedEvents) {
    const id = event.getId();
    if (
      !id ||
      !matchesEnum(event.getType(), EventType.RoomMessage) ||
      isRowlessTimelineEvent(event) ||
      event.isRedacted() ||
      isTrustedAgentSender(event.getSender(), event.getRoomId()) ||
      attachmentSends.hiddenEventIds.has(id) ||
      isHidden(event)
    )
      continue;
    const caption = attachmentSends.byAnchor.get(id)?.caption;
    items.push({ id, bodyEvent: caption && !caption.isRedacted() ? caption : event });
  }
  return items;
};
