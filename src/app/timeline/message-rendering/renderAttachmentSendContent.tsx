import type { ComponentProps } from 'react';
import { EventStatus, type EventTimelineSet, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { CompleteAttachmentSend } from '../../event-store/timeline/completeAttachmentSends';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  hasUndecryptedNewerEdit,
} from '../../matrix/room';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { MessageEditNotDecryptedContent } from '../../messages/content/FallbackContent';
import { readFileName, readImageAttachment } from '../../messages/content/MsgTypeRenderers';
import { MessageEditor } from '../../messages/edit/MessageEditor';
import type { MessageEditDraft } from '../../messages/edit/useMessageEditDraft';
import { FailedSendActions } from '../../messages/FailedSendActions';
import { captionShowsHiddenPaste, PasteAttachmentsContext } from '../../messages/pasteAttachments';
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
    const memberSet =
      (root && root !== id ? room.getThread(root)?.timelineSet : undefined) ?? timelineSet;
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
        groupedAttachment={id !== captionId}
        wrapFileCaption={undefined}
        wrapTextBody={undefined}
      />
    );
    const shownInCaption = !editDraft && captionShowsHiddenPaste(pasteAttachments, captionId, id);
    return { event, id, content, body, edit, editWarning, sendState, shownInCaption };
  });
  const caption = group.caption ? members.pop() : undefined;
  const blocks: (typeof members)[] = [];
  const isPhoto = (content: Record<string, unknown>) => {
    if (content.msgtype !== 'm.image') return false;
    const image = readImageAttachment(content);
    return !!image && image !== 'file';
  };
  for (const file of members) {
    const last = blocks.at(-1);
    if (last?.[0] && isPhoto(last[0].content) && isPhoto(file.content)) last.push(file);
    else blocks.push([file]);
  }
  const drawFile = ({ id, body, editWarning, shownInCaption }: (typeof members)[number]) =>
    (!shownInCaption || editWarning) && (
      <div key={id} className={css.file}>
        {!shownInCaption && body(true)}
        {editWarning}
      </div>
    );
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
            value={
              pastes &&
              pasteAttachments && {
                pastes,
                autoPreview: !!template.autoPreview,
                hiddenEventIds: pasteAttachments.hiddenEventIds,
              }
            }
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
  return { node, caption, firstAttachmentName: readFileName(members[0]!.content) ?? null };
};
