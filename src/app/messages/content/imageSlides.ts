import { createContext } from 'react';
import { MsgType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { IImageInfo } from '../../matrix/types/common';
import {
  getEventAttachmentOwnerForEdit,
  type EventAttachmentOwner,
} from '../../matrix/protocol/eventAttachments';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { readImageAttachment } from './MsgTypeRenderers';

/** One picture the image viewer can page to: an `m.image` event the timeline shows as an image. */
export type ImageSlide = {
  eventId: string;
  body: string;
  url: string;
  mimeType: string;
  info: IImageInfo;
  encInfo?: EncryptedAttachmentInfo;
  owner?: EventAttachmentOwner;
};

type ImageSlidesScope = {
  getSlides: () => readonly ImageSlide[];
  openViewer?: (slide: ImageSlide, attachmentKey: string) => void;
  /** The photo whose shortcuts stay hidden until the viewer closes, even while paging. */
  openingEventId?: string;
};

/**
 * The open conversation's pictures and viewer. Without a scope (search results, pins, a
 * sub-agent's view), the viewer shows only the picture it opened on.
 */
export const ImageSlidesContext = createContext<ImageSlidesScope | undefined>(undefined);

/**
 * The pictures among `events`, in their order, as the timeline shows them: at their newest edit
 * among the relations of `timelineSetFor(event)`, the set its row reads edits from, with that
 * revision as the owner. Left out: stickers, redacted and undecrypted events, spoilers, rows `isHidden` hides,
 * images of senders the reader ignores, and images the timeline shows as a file row.
 */
export const buildImageSlides = (
  events: readonly MatrixEvent[],
  timelineSetFor: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined,
  isHidden: (event: MatrixEvent) => boolean,
  ignoredUserIds: ReadonlySet<string>
): ImageSlide[] =>
  events.flatMap((event): ImageSlide[] => {
    const eventId = event.getId();
    if (!eventId || event.getType() !== 'm.room.message' || event.isRedacted()) return [];
    if (event.isDecryptionFailure() || ignoredUserIds.has(event.getSender() ?? '')) return [];
    const edit = getEditedEvent(eventId, event, timelineSetFor(event));
    const content = getLatestMessageContent(event, edit) as Record<string, unknown>;
    if (content.msgtype !== MsgType.Image || content[MEDIA_SPOILER_PROPERTY] === true) return [];
    const image = readImageAttachment(content);
    if (!image || image === 'file' || isHidden(event)) return [];
    return [{ eventId, ...image, owner: getEventAttachmentOwnerForEdit(event, edit) }];
  });
