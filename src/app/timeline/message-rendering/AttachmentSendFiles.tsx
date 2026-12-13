import type { ReactNode } from 'react';
import { MAX_ATTACHMENT_PHOTO_PREVIEWS as MAX_TILES } from '../../event-store/timeline/completeAttachmentSends';
import { MsgType, type MatrixEvent } from 'matrix-js-sdk';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { getMediaCaption } from '../../messages/content/bodyUrls';
import { readImageAttachment } from '../../messages/content/MsgTypeRenderers';
import { pickRenderer } from '../../plugins/messageRenderers';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import * as css from './attachmentSendContent.css';

type Attachment = {
  id: string;
  event: MatrixEvent;
  content: Record<string, unknown>;
  body: (hydrateLongText: boolean, albumMore?: number) => ReactNode;
  after: ReactNode;
  shownInCaption: boolean;
  plain: boolean;
};

/** Only consecutive plain photos share a grid. All other bodies stay in their own slot. */
export function AttachmentSendFiles({
  files,
  roomId,
}: {
  files: readonly Attachment[];
  roomId: string;
}) {
  const viewerId = useMatrixClient().getUserId() ?? undefined;
  const config = usePluginClientConfig();
  useAgentTrustVersion(roomId);
  const canCrop = ({ id, event, content, plain }: Attachment) => {
    if (
      !plain ||
      content.msgtype !== MsgType.Image ||
      content[MEDIA_SPOILER_PROPERTY] === true ||
      getMediaCaption(content)
    )
      return false;
    const image = readImageAttachment(content);
    const sender = event.getSender();
    return (
      image &&
      image !== 'file' &&
      sender &&
      // Agent cards and plugin bodies take precedence over the built-in photo renderer.
      !isTrustedMindroomAgent(sender, viewerId, roomId) &&
      !getThreadSummaryInfo(content) &&
      !pickRenderer(
        config,
        { eventId: id, roomId, type: event.getType(), sender, content },
        viewerId
      )
    );
  };

  const blocks: Attachment[][] = [];
  let photos: Attachment[] | undefined;
  for (const file of files) {
    if (canCrop(file)) {
      if (!photos) {
        photos = [];
        blocks.push(photos);
      }
      photos.push(file);
    } else {
      photos = undefined;
      blocks.push([file]);
    }
  }
  return blocks.map((block) => {
    const first = block[0]!;
    if (block.length === 1)
      return (
        (!first.shownInCaption || first.after) && (
          <div key={first.id} className={css.file}>
            {!first.shownInCaption && first.body(true)}
            {first.after}
          </div>
        )
      );
    return (
      <div
        key={first.id}
        className={css.gallery}
        data-photo-count={Math.min(block.length, MAX_TILES)}
      >
        {block.slice(0, MAX_TILES).map(({ id, body }, i) => (
          <div key={id} className={css.tile}>
            {body(true, i === MAX_TILES - 1 ? block.length - MAX_TILES : 0)}
          </div>
        ))}
      </div>
    );
  });
}
