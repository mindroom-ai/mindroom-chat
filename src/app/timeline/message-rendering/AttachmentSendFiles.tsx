import type { ReactNode } from 'react';
import { MsgType, type MatrixEvent } from 'matrix-js-sdk';
import classNames from 'classnames';
import { matchesEnum } from '../../lib/matchesEnum';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getLongTextSource } from '../../matrix/protocol/longText';
import { getPasteAttachmentFile } from '../../matrix/protocol/pasteAttachmentMarker';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { getMediaCaption } from '../../messages/content/bodyUrls';
import type { MessageSelectionSource } from '../../messages/Message';
import {
  hasTextFilePreview,
  readImageAttachment,
  readMediaSource,
} from '../../messages/content/MsgTypeRenderers';
import { useGlassHighlight } from '../../ui/glass/liquid/useLiquidGlass';
import { FileDivider } from '../../ui/FileIdentity.css';
import { CompactFileCard, FileCard } from '../../messages/content/FileRow.css';
import { MessageEvent } from '../../matrix/types/room';
import { pickRenderer } from '../../plugins/messageRenderers';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import * as css from './attachmentSendContent.css';

type Attachment = {
  id: string;
  event: MatrixEvent;
  content: Record<string, unknown>;
  body: (hydrateLongText: boolean, albumMore?: number, withinFileGroup?: boolean) => ReactNode;
  after: ReactNode;
  shownInCaption: boolean;
  plain: boolean;
  selectionSource?: MessageSelectionSource;
};

const MAX_TILES = 4;

type BlockKind = 'photos' | 'files' | 'single';

function FileGroup({ files }: { files: readonly Attachment[] }) {
  const ref = useGlassHighlight<HTMLDivElement>();
  return (
    <div ref={ref} className={classNames(FileCard, CompactFileCard)} data-attachment-file-group="">
      {files.map(({ id, body }) => (
        <div key={id} className={FileDivider}>
          {body(true, undefined, true)}
        </div>
      ))}
    </div>
  );
}

/** Only consecutive native photos or ordinary files share a surface. Other bodies keep their slots. */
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
  const kindOf = ({ id, event, content, plain }: Attachment): BlockKind => {
    const { msgtype } = content;
    const type = event.getType();
    const sender = event.getSender();
    if (!plain || !sender || getMediaCaption(content)) return 'single';
    if (msgtype === MsgType.Image) {
      const image = readImageAttachment(content);
      if (!image || image === 'file' || content[MEDIA_SPOILER_PROPERTY] === true) return 'single';
    } else if (
      msgtype !== MsgType.File ||
      !matchesEnum(type, MessageEvent.RoomMessage) ||
      !readMediaSource(content) ||
      hasTextFilePreview(content) ||
      getPasteAttachmentFile(content) ||
      getLongTextSource(content)
    )
      return 'single';

    // Agent cards and plugin bodies take precedence over the built-in attachment renderers.
    if (
      isTrustedMindroomAgent(sender, viewerId, roomId) ||
      getThreadSummaryInfo(content) ||
      pickRenderer(config, { eventId: id, roomId, type, sender, content }, viewerId)
    )
      return 'single';
    return msgtype === MsgType.Image ? 'photos' : 'files';
  };

  const blocks: { kind: BlockKind; items: Attachment[] }[] = [];
  for (const file of files) {
    const kind = kindOf(file);
    const previous = blocks.at(-1);
    if (kind !== 'single' && previous?.kind === kind) previous.items.push(file);
    else blocks.push({ kind, items: [file] });
  }
  return blocks.map(({ kind, items }) => {
    const first = items[0]!;
    if (items.length === 1)
      return (
        (!first.shownInCaption || first.after) && (
          <div
            key={first.id}
            className={css.file}
            data-selection-room={first.selectionSource?.roomId}
            data-selection-thread={first.selectionSource?.threadId}
            data-selection-event={first.selectionSource?.eventId}
          >
            {!first.shownInCaption && first.body(true)}
            {first.after}
          </div>
        )
      );
    if (kind === 'files') return <FileGroup key={first.id} files={items} />;
    return (
      <div
        key={first.id}
        className={css.gallery}
        data-photo-count={Math.min(items.length, MAX_TILES)}
      >
        {items.slice(0, MAX_TILES).map(({ id, body }, i) => (
          <div key={id} className={css.tile}>
            {body(true, i === MAX_TILES - 1 ? items.length - MAX_TILES : 0)}
          </div>
        ))}
      </div>
    );
  });
}
