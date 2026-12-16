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
import { getMxIdLocalPart } from '../matrix/matrix';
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

type RoomInputReplyPreviewProps = {
  room: Room;
  replyDraft: IReplyDraft;
  /** Whether the reply is being sent, optionally with a visible status label. */
  submitPending: boolean | string;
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
              {preview}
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
