import { useEffect, useReducer } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { Box, Icon, Icons, Text } from 'folds';
import { IconButton } from '../ui/glass/GlassPrimitives';
import { ReplyLayout } from '../messages/layout/layout';
import type { IReplyDraft } from './roomInputDrafts';
import { getMemberDisplayName } from '../matrix/room';
import { getQuotedContent } from '../matrix/quotedContent';
import { findReply } from '../matrix/client/unopenedThreadEdits';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { getMxIdLocalPart } from '../matrix/matrix';
import { useRoomEvent } from '../event-store/cache/useRoomEvent';
import {
  getReplyPreviewText,
  replaceMatrixUserIdsWithDisplayNames,
} from '../event-store/threads/threadMessagePreview';
import { RoomInputReplyContext } from './RoomInputExtensions';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { revealDirectionControls } from '../ui/directional';

/**
 * The content of the message replied to, for the bar's preview. A reply target kept on disk for an
 * encrypted room names its message only (`replyDraftAtRest`), so after a reload the text comes from
 * the message, once the room has it and it decrypts; until then the bar says it is encrypted.
 */
const useQuotedContent = (room: Room, replyDraft: IReplyDraft): Record<string, unknown> => {
  const kept = !!replyDraft.body || replyDraft.previewText !== undefined;
  const { eventId } = replyDraft;
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (kept) return undefined;
    // The message, or an edit of it, arrives or decrypts.
    const onEvent = (event: MatrixEvent) => {
      if (event.getId() === eventId || event.getRelation()?.event_id === eventId) refresh();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.client.on(MatrixEventEvent.Decrypted, onEvent);
    return () => {
      room.removeListener(RoomEvent.Timeline, onEvent);
      room.client.removeListener(MatrixEventEvent.Decrypted, onEvent);
    };
  }, [eventId, kept, room]);
  if (kept) return { body: replyDraft.body, formatted_body: replyDraft.formattedBody };
  const message = room.findEventById(eventId);
  return message && !isUnreadableYet(message)
    ? getQuotedContent(room, eventId, message)
    : { msgtype: 'm.bad.encrypted' };
};

/** A restored caption can be in the upload's thread cache but not the SDK timeline. */
function RestoredCaptionPreview({
  room,
  threadId,
  quoteEventId,
  fallback,
}: {
  room: Room;
  threadId: string;
  quoteEventId: string;
  fallback: string | undefined;
}) {
  const { t } = useTranslation();
  const thread = room.getThread(threadId);
  const caption = useRoomEvent(
    room,
    quoteEventId,
    () =>
      room.findEventById(quoteEventId) ?? (thread ? findReply(thread, quoteEventId) : undefined),
    { threadId, watchThreadRedactions: true }
  );
  if (
    !caption ||
    caption.isRedacted() ||
    isKnownRedactedEventId(room, quoteEventId) ||
    isUnreadableYet(caption)
  ) {
    return fallback;
  }
  const content = getQuotedContent(room, quoteEventId, caption);
  return typeof content.body === 'string' ? getReplyPreviewText(room, content, t) : fallback;
}

type RoomInputReplyPreviewProps = {
  room: Room;
  replyDraft: IReplyDraft;
  /** The reply is being sent; the bar says so until the server has it. */
  submitPending: boolean;
  onCancel: () => void;
};

/**
 * The bar above the composer naming the message being replied to, with a one-line preview of
 * it. A preview text the draft brings (a canvas title) shows as written; a body shows without
 * its Markdown. Mentions read as the members' names, and direction controls as code points.
 */
export function RoomInputReplyPreview({
  room,
  replyDraft,
  submitPending,
  onCancel,
}: RoomInputReplyPreviewProps) {
  const { t } = useTranslation();
  const sender =
    getMemberDisplayName(room, replyDraft.userId) ??
    getMxIdLocalPart(replyDraft.userId) ??
    replyDraft.userId;
  const quoted = useQuotedContent(room, replyDraft);
  const preview = replyDraft.previewText
    ? replaceMatrixUserIdsWithDisplayNames(
        room,
        revealDirectionControls(replyDraft.previewText),
        '@'
      )
    : getReplyPreviewText(room, quoted, t);
  const restoredCaptionId =
    !replyDraft.body && replyDraft.previewText === undefined ? replyDraft.quoteEventId : undefined;

  const isThreadReply = replyDraft.relation?.rel_type === RelationType.Thread;

  return (
    <RoomInputReplyContext room={room} relation={replyDraft.relation} pendingSend={submitPending}>
      <Box grow="Yes" basis="No" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
        {!isThreadReply && (
          <Icon
            size="50"
            src={Icons.ReplyArrow}
            data-directional
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          />
        )}
        <Box grow="Yes" basis="No" style={{ minWidth: 0 }}>
          <ReplyLayout
            username={
              <Text as="span" size="T300" truncate>
                <b>{sender}</b>
              </Text>
            }
          >
            <Text size="T300" priority="300" truncate>
              {restoredCaptionId ? (
                <RestoredCaptionPreview
                  room={room}
                  threadId={replyDraft.eventId}
                  quoteEventId={restoredCaptionId}
                  fallback={preview}
                />
              ) : (
                preview
              )}
            </Text>
          </ReplyLayout>
        </Box>
        <IconButton
          style={{ flexShrink: 0 }}
          size="300"
          radii="300"
          variant="SurfaceVariant"
          aria-label={t('composer.cancelReply')}
          onClick={onCancel}
        >
          <Icon size="50" src={Icons.Cross} />
        </IconButton>
      </Box>
    </RoomInputReplyContext>
  );
}
