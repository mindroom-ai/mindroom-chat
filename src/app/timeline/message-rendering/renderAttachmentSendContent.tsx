import type { ComponentProps, ReactNode } from 'react';
import { EventStatus, type EventTimelineSet, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { CompleteAttachmentSend } from '../../event-store/timeline/completeAttachmentSends';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  getUnresolvedMessageEdit,
  hasUndecryptedNewerEdit,
} from '../../matrix/room';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { MessageEditNotDecryptedContent } from '../../messages/content/FallbackContent';
import { readFileName } from '../../messages/content/MsgTypeRenderers';
import { MessageEditor } from '../../messages/edit/MessageEditor';
import type { MessageEditDraft } from '../../messages/edit/useMessageEditDraft';
import { FailedSendActions } from '../../messages/FailedSendActions';
import { captionShowsHiddenPaste, PasteAttachmentsContext } from '../../messages/pasteAttachments';
import { memberTimelineSet } from '../../event-store/timeline/attachmentSendPresentation';
import { CollapsibleMessage } from '../CollapsibleMessage';
import { visibleSendAttachments } from '../timelineAttachmentCount';
import { getSendStateEvent, PENDING_SEND_STATUSES } from '../pluginMessageGroups';
import {
  getCollapsibleMessageMeasurementKey,
  getCollapsibleMessageMode,
  shouldForceCollapsibleMessageOverflow,
} from '../threadCollapsibleMessages';
import { AttachmentSendFiles } from './AttachmentSendFiles';
import type { LiveReplyMessageContent } from './LiveReplyMessageContent';
import type { TimelineMessageData } from './types';
import * as css from './attachmentSendContent.css';

/** The caption and attachment blocks of an existing complete send, in slot order. */
export const renderAttachmentSendContent = ({
  group,
  room,
  timelineSet,
  openThreadId,
  template,
  CaptionContent,
  captionConversation,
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
  openThreadId?: string;
  template: ComponentProps<typeof RenderMessageContent>;
  CaptionContent: typeof RenderMessageContent | typeof LiveReplyMessageContent;
  captionConversation?: ComponentProps<typeof RenderMessageContent>['messageConversation'];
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
  const collapseFiles =
    visibleSendAttachments(group, pasteAttachments, { includeCaptionPastes: !!editDraft }).length >
    1;
  const members = group.members.map((event) => {
    const id = event.getId()!;
    const shownInCaption = !editDraft && captionShowsHiddenPaste(pasteAttachments, captionId, id);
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
    const edited = !!edit || !!event.replacingEvent();
    const Content = event === group.caption ? CaptionContent : RenderMessageContent;
    const messageConversation = event === group.caption ? captionConversation : undefined;
    const unresolvedEdit = messageConversation
      ? getUnresolvedMessageEdit(id, event, memberSet)
      : undefined;
    const body = (hydrateLongText: boolean, albumMore?: number, withinFileGroup?: boolean) => (
      <Content
        {...template}
        autoPreview={event !== group.caption && collapseFiles ? false : template.autoPreview}
        eventId={id}
        mEvent={event}
        eventType={event.getType()}
        msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
        ts={event.getTs()}
        threadId={root && root !== id ? root : template.threadId}
        getContent={(() => content) as <T>() => T}
        edited={edited}
        attachmentEdit={edit}
        editedEvent={event === group.caption ? edit : undefined}
        albumMore={albumMore}
        withinFileGroup={withinFileGroup}
        pendingSend={PENDING_SEND_STATUSES.has(sendState.status)}
        failedSend={sendState.status === EventStatus.NOT_SENT}
        hydrateLongText={hydrateLongText}
        groupedAttachment={event !== group.caption}
        messageConversation={messageConversation}
        unresolvedEdit={unresolvedEdit}
        wrapFileCaption={undefined}
        wrapTextBody={undefined}
      />
    );
    // The row handles a non-caption anchor. The thread footer only handles a failed original root.
    const ownsRetry =
      event === group.caption
        ? !editDraft && (id !== openThreadId || sendState !== event)
        : event !== group.anchor;
    const retry = ownsRetry && !template.readOnly && sendState.status === EventStatus.NOT_SENT && (
      <FailedSendActions room={room} event={sendState} />
    );
    const after: ReactNode = (editWarning || retry) && (
      <>
        {editWarning}
        {retry}
      </>
    );
    const plain = !edited && !editWarning && !sendState.status && !shownInCaption;
    return { event, id, content, body, edit, after, shownInCaption, plain };
  });
  const caption = members.find((member) => member.event === group.caption);
  const files = members.filter((member) => member.event !== group.caption);
  const captionBody = () => {
    if (!caption) return null;
    const { event, id, content, edit, body } = caption;
    if (editDraft) return <MessageEditor room={room} mEvent={event} draft={editDraft} />;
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
                autoPreview: !!template.mediaAutoLoad,
                hiddenEventIds: pasteAttachments.hiddenEventIds,
              }
            }
          >
            {captionBody()}
          </PasteAttachmentsContext>
          {caption.after}
        </div>
      )}
      <AttachmentSendFiles files={files} roomId={room.roomId} />
    </div>
  );
  return {
    node,
    caption,
    firstAttachmentName:
      group.anchor === group.caption ? undefined : (readFileName(files[0]?.content ?? {}) ?? null),
  };
};
