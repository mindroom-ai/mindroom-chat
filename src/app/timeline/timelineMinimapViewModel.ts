import type { TFunction } from 'i18next';
import { EventType } from 'matrix-js-sdk';
import { isTrustedAgentSender } from '../matrix/protocol/untrustedContent';
import { getLocalizedThreadMessagePreviewText } from '../event-store/threads/threadMessagePreview';
import { matchesEnum } from '../lib/matchesEnum';
import type { AttachmentSendRows } from './attachmentSendRows';

export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_MAX_SLOTS = 44;
export const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = 'calc(100vh - 18rem)';

export type TimelineMinimapItem = {
  /** Event ID of the non-agent message the stripe points at. */
  id: string;
  /** Single-line preview of the non-agent message. */
  userText: string | null;
  /** Preview of the final agent reply before the next non-agent message. */
  agentText: string | null;
};

export type TimelineMinimapEvent = {
  getId(): string | undefined;
  getType(): string;
  getSender?(): string | undefined;
  getRoomId?(): string | undefined;
  getContent(): Record<string, unknown>;
  isRedacted?(): boolean;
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

const compactMinimapPreview = (text: string | null | undefined): string | null => {
  const compact = text?.replace(/\s+/g, ' ').trim() ?? '';
  return compact.length > 0 ? compact : null;
};

type MinimapSourceKind = 'user' | 'agent' | 'redactedUser' | 'other';

const resolveMinimapSourceKind = (mEvent: TimelineMinimapEvent): MinimapSourceKind => {
  if (!matchesEnum(mEvent.getType(), EventType.RoomMessage)) return 'other';
  const fromAgent = isTrustedAgentSender(mEvent.getSender?.(), mEvent.getRoomId?.());
  if (mEvent.isRedacted?.()) {
    // A redacted human question gets no stripe but must
    // still end the previous question's reply-pairing run.
    return fromAgent ? 'other' : 'redactedUser';
  }
  return fromAgent ? 'agent' : 'user';
};

const resolveMinimapPreviewText = (mEvent: TimelineMinimapEvent, t?: TFunction): string | null => {
  return compactMinimapPreview(getLocalizedThreadMessagePreviewText(mEvent.getContent(), t));
};

/**
 * One minimap item per rendered message that was NOT sent by a MindRoom
 * agent (rendered as up to `TIMELINE_MINIMAP_MAX_SLOTS` stripes), each
 * carrying its own preview plus the final agent reply that arrived before
 * the next non-agent message (mirrors the reference implementation's
 * user/assistant turn pairing).
 */
export const deriveTimelineMinimapItems = (
  loadedEvents: readonly TimelineMinimapEvent[],
  t?: TFunction,
  attachmentSends?: AttachmentSendRows
): TimelineMinimapItem[] => {
  const hidden = attachmentSends?.hiddenEventIds;
  const events = hidden?.size
    ? loadedEvents.filter((event) => !hidden.has(event.getId() ?? ''))
    : loadedEvents;
  const previewText = (event: TimelineMinimapEvent) => {
    const caption = attachmentSends?.byAnchor.get(event.getId() ?? '')?.caption;
    return (
      (caption && resolveMinimapPreviewText(caption, t)) ?? resolveMinimapPreviewText(event, t)
    );
  };
  const kinds = events.map(resolveMinimapSourceKind);
  const items: TimelineMinimapItem[] = [];

  for (let index = 0; index < events.length; index += 1) {
    if (kinds[index] !== 'user') continue;

    const mEvent = events[index]!;
    const eventId = mEvent.getId();
    if (!eventId) continue;

    let turnEnd = index + 1;
    while (
      turnEnd < events.length &&
      kinds[turnEnd] !== 'user' &&
      kinds[turnEnd] !== 'redactedUser'
    ) {
      turnEnd += 1;
    }

    let agentText: string | null = null;
    for (let cursor = turnEnd - 1; cursor > index; cursor -= 1) {
      if (kinds[cursor] !== 'agent') continue;
      const preview = previewText(events[cursor]!);
      if (preview !== null) {
        agentText = preview;
        break;
      }
    }

    items.push({
      id: eventId,
      userText: previewText(mEvent),
      agentText,
    });
  }

  return items;
};
