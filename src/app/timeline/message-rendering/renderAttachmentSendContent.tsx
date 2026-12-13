import type { ComponentProps } from 'react';
import { Box, Text } from 'folds';
import { EventStatus, type EventTimelineSet, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { CompleteAttachmentSend } from '../../event-store/timeline/completeAttachmentSends';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  hasUndecryptedNewerEdit,
} from '../../matrix/room';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { getPasteAttachmentFile } from '../../matrix/protocol/pasteAttachmentMarker';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { MessageEditNotDecryptedContent } from '../../messages/content/FallbackContent';
import { FileDownloadButton } from '../../messages/content/FileHeader';
import {
  readFileName,
  readMediaSource,
  visibleAttachmentFilename,
} from '../../messages/content/MsgTypeRenderers';
import { MessageEditor } from '../../messages/edit/MessageEditor';
import type { MessageEditDraft } from '../../messages/edit/useMessageEditDraft';
import { FailedSendActions } from '../../messages/FailedSendActions';
import { MessageCopyLinkItem } from '../../messages/Message';
import { captionShowsHiddenPaste, PasteAttachmentsContext } from '../../messages/pasteAttachments';
import { revealDirectionControls } from '../../ui/directional';
import { memberTimelineSet } from '../../event-store/timeline/attachmentSendPresentation';
import { CollapsibleMessage } from '../CollapsibleMessage';
import { getSendStateEvent, PENDING_SEND_STATUSES } from '../pluginMessageGroups';
import {
  getCollapsibleMessageMeasurementKey,
  getCollapsibleMessageMode,
  shouldForceCollapsibleMessageOverflow,
} from '../threadCollapsibleMessages';
import type { TimelineMessageData } from './types';
import * as css from './attachmentSendContent.css';

/** Only consecutive images share a grid. Files always stay in slot order. */
export const renderAttachmentSendContent = ({
  group,
  room,
  timelineSet,
  template,
  pasteAttachments,
  renderedEvents,
  editDraft,
  liveExpansionIds,
  consumeLiveExpansion,
  isAgentReply,
}: {
  group: CompleteAttachmentSend;
  room: Room;
  timelineSet: EventTimelineSet;
  template: ComponentProps<typeof RenderMessageContent>;
  pasteAttachments: TimelineMessageData['pasteAttachments'];
  renderedEvents?: MatrixEvent[];
  editDraft?: MessageEditDraft;
  liveExpansionIds: Set<string>;
  consumeLiveExpansion: (id: string) => void;
  isAgentReply: boolean;
}) => {
  const captionId = group.caption?.getId() ?? '';
  const pastes = pasteAttachments?.byCaption.get(captionId);
  pastes?.forEach(({ event }) => renderedEvents?.push(event));
  const members = group.members.map((event) => {
    const id = event.getId()!;
    const root = event.threadRootId;
    const memberSet = memberTimelineSet(room, event, timelineSet);
    const edit = getEditedEvent(id, event, memberSet);
    const content = getLatestMessageContent(event, edit) as Record<string, unknown>;
    const sendState = getSendStateEvent(event, edit);
    const editWarning = hasUndecryptedNewerEdit(id, event, memberSet, edit) && (
      <div>
        <MessageEditNotDecryptedContent />
      </div>
    );
    renderedEvents?.push(event, ...getPendingEdits(id, event, memberSet));
    const body = (hydrateLongText: boolean) => (
      <RenderMessageContent
        {...template}
        eventId={id}
        mEvent={event}
        eventType={event.getType()}
        msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
        ts={event.getTs()}
        threadId={root && root !== id ? root : template.threadId}
        getContent={(() => content) as <T>() => T}
        edited={!!edit || !!event.replacingEvent()}
        pendingSend={PENDING_SEND_STATUSES.has(sendState.status)}
        failedSend={sendState.status === EventStatus.NOT_SENT}
        hydrateLongText={hydrateLongText}
        wrapFileCaption={undefined}
        wrapTextBody={undefined}
      />
    );
    return { event, id, content, body, edit, editWarning, sendState };
  });
  const caption = members.find((member) => member.event === group.caption);
  const files = members.filter((member) => member.event !== group.caption);
  const blocks: (typeof members)[] = [];
  const inline = (id: string) =>
    !editDraft && captionShowsHiddenPaste(pasteAttachments, captionId, id);
  for (const file of files) {
    const last = blocks.at(-1);
    if (last?.[0]?.content.msgtype === 'm.image' && file.content.msgtype === 'm.image')
      last.push(file);
    else blocks.push([file]);
  }
  const drawFile = (file: (typeof members)[number]) => {
    const { event, id, content, body } = file;
    const shownInline = inline(id);
    const filename =
      (shownInline ? getPasteAttachmentFile(content)?.fileName : readFileName(content)) ?? '';
    const source = readMediaSource(content);
    const showName = shownInline || !visibleAttachmentFilename(content);
    return (
      <div key={id} className={css.file}>
        {!shownInline && body(true)}
        {file.editWarning}
        <Box alignItems="Center" gap="100">
          {showName && filename && (
            <Text as="span" size="T200" truncate title={revealDirectionControls(filename)}>
              {revealDirectionControls(filename)}
            </Text>
          )}
          {!shownInline && showName && source && (
            <FileDownloadButton
              {...source}
              owner={getEventAttachmentOwner(event)}
              filename={filename}
              mimeType="application/octet-stream"
            />
          )}
          <MessageCopyLinkItem
            room={room}
            eventId={id}
            attachmentName={revealDirectionControls(filename)}
          />
        </Box>
      </div>
    );
  };
  const captionBody = () => {
    if (!caption) return null;
    const { event, id, content, edit, body } = caption;
    if (editDraft) {
      return (
        <MessageEditor room={room} mEvent={event} onDone={editDraft.onDone} draft={editDraft} />
      );
    }
    if (pastes) return body(true);
    const mode = getCollapsibleMessageMode(id, content, liveExpansionIds, isAgentReply);
    return (
      <CollapsibleMessage
        expansionKey={id}
        collapseMode={mode}
        forceOverflowing={shouldForceCollapsibleMessageOverflow(content)}
        measurementKey={getCollapsibleMessageMeasurementKey(event, mode, edit)}
        onInitialExpandConsumed={() => consumeLiveExpansion(id)}
      >
        {({ loadFullContent }) => body(loadFullContent)}
      </CollapsibleMessage>
    );
  };
  const node = (
    <div className={css.content}>
      {caption && (
        <div>
          <PasteAttachmentsContext
            value={pastes && { pastes, autoPreview: !!template.autoPreview }}
          >
            {captionBody()}
          </PasteAttachmentsContext>
          {caption.editWarning}
          {!editDraft &&
            !template.readOnly &&
            caption.sendState.status === EventStatus.NOT_SENT && (
              <FailedSendActions room={room} event={caption.sendState} />
            )}
        </div>
      )}
      {blocks.map((block) =>
        block.length === 1 ? (
          drawFile(block[0]!)
        ) : (
          <div key={block[0]!.id} className={css.gallery}>
            {block.map(drawFile)}
          </div>
        )
      )}
    </div>
  );
  return {
    node,
    caption,
    firstAttachmentName:
      group.anchor === group.caption ? undefined : (readFileName(files[0]!.content) ?? null),
  };
};
