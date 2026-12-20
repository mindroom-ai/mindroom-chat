import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { readReplyPhase } from '../../matrix/protocol/aiRun';
import { confirmedEventId } from '../../event-store/threads/threadRouteUtils';
import { CSSProperties, ReactNode, isValidElement, lazy, Suspense, useMemo } from 'react';
import { MatrixEvent, MsgType } from 'matrix-js-sdk';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  MAudio,
  MBadEncrypted,
  MNotDecrypted,
  MFile,
  MImage,
  MLocation,
  MSticker,
  MText,
  MVideo,
  UnsupportedContent,
  imageAttachmentKey,
  readFileName,
  readMediaSource,
} from './MsgTypeRenderers';
import { RenderBody } from './RenderBody';
import { AttachmentActions } from './AttachmentActions';
import { hasAttachmentLink } from '../MessageCopyLinkItem';
import { FALLBACK_MIMETYPE } from '../../lib/mimeTypes';
import { matchesEnum } from '../../lib/matchesEnum';
import { AttachmentViewer } from '../viewers/AttachmentViewer';
import { isTextPreviewableFile, isXlsxFile } from './fileTextPreview';
import { FileContent, ReadPdfFile, ReadXlsxFile } from './FileContent';
import { InlineFilePreview } from './InlineFilePreview';
import { ImageContent } from './ImageContent';
import { ThumbnailContent } from './ThumbnailContent';
import { VideoContent } from './VideoContent';
import type { RenderImageContentArgs } from './MsgTypeRenderers';
import { UrlPreviewCard, UrlPreviewHolder } from '../url-preview/UrlPreviewCard';
import { Image, Video } from '../../ui/media/Media';
import { PdfViewer } from '../viewers/PdfViewer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { renderAgentMessageContent } from './renderAgentMessageContent';
import { MessageEditedContent } from './FallbackContent';
import { getMessageStateSuffixRenderer } from './messageStateSuffix';
import { getFormattedMessageBody, getMediaCaption } from './bodyUrls';
import {
  getEventAttachmentOwner,
  getEventAttachmentOwnerForEdit,
  type EventAttachmentOwner,
} from '../../matrix/protocol/eventAttachments';
import { isVisibleRouterVoiceEcho } from '../../matrix/protocol/transcribingPlaceholder';
import { hasMindroomAgentMessageMetadata } from '../../matrix/protocol/agentIdentity';
import { MessageEvent } from '../../matrix/types/room';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { ToolCallMessageContext, type ToolCallMessage } from '../agent-run/toolCallStatus';
import { ToolCallsFold } from '../agent-run/ToolCallsFold';
import { readCallRow } from '../../matrix/protocol/callRow';
import { LazyCallRow } from '../../calls/transcription/LazyCallRow';
import { useMessageBodyFormatter } from '../../plugins/messageBodyFormatters';
import { useMessageLinkMatcher } from '../../plugins/messageLinks';
import { useMessageRenderer, type PluginEvent } from '../../plugins/messageRenderers';
import { isEventOrderedAfter } from '../../matrix/editEvent';
import { withoutEventNonce } from '../../matrix/protocol/eventNonce';
import type { MessageConversation } from '../../plugins/messageDecoration';
import { PluginMessageContent } from './PluginMessageContent';
import { PasteAttachmentContent } from './PasteAttachmentContent';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';
import { revealDirectionControls } from '../../ui/directional';
import { isPollStartEventType } from '../../event-store/polls/pollProtocol';
import { getLocalizedThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { getLongTextSource } from '../../matrix/protocol/longText';

const PollCard = lazy(async () => ({ default: (await import('./PollCard')).PollCard }));

const MSG_TYPES: ReadonlySet<string> = new Set(Object.values(MsgType));

/** Whether `value`, an event's `msgtype`, is one the SDK names. */
const isMsgType = (value: string): value is MsgType => MSG_TYPES.has(value);
const isTextMsgType = (type: MsgType | undefined) =>
  type === MsgType.Text || type === MsgType.Notice || type === MsgType.Emote;

/** How text bodies are parsed and decorated. */
type BodyOptions = {
  urlPreview?: boolean;
  highlightRegex?: RegExp;
  hydrateLongText?: boolean;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
};

type RenderMessageContentProps = BodyOptions & {
  mEvent?: MatrixEvent;
  eventId?: string;
  displayName: string;
  msgType: string;
  eventType?: string;
  roomId?: string;
  threadId?: string;
  getContent: <T>() => T;
  /** Sent time, which link previews are requested for. */
  ts: number;
  edited?: boolean;
  contentRevisionTs?: number;
  pendingSend?: boolean;
  failedSend?: boolean;
  /** Load images and videos without a click. */
  mediaAutoLoad?: boolean;
  /** Open small text attachment previews automatically in the timeline. */
  autoPreview?: boolean;
  /** A member of a complete attachment send has no individual message menu. */
  groupedAttachment?: boolean;
  /** Ordinary files in a run already have a shared surface. */
  withinFileGroup?: boolean;
  attachmentEdit?: MatrixEvent;
  /** Present for a cropped album tile; nonzero only on the last visible tile. */
  albumMore?: number;
  /** Fold a text file's caption separately from its drawer in the timeline. */
  wrapFileCaption?: (caption: ReactNode) => ReactNode;
  /** Fold plain timeline text without clipping the previews it renders below the body. */
  wrapTextBody?: (body: ReactNode) => ReactNode;
  /** Draw a hairline around attachments that sit on a surface of their own color. */
  outlineAttachment?: boolean;
  /** Keep a canvas's notice and action without mounting its inline page. */
  canvasAsNotice?: boolean;
  /** Shown in another thread's view (a fork's prefix): its cards offer no decisions there. */
  readOnly?: boolean;
  /** A timeline row can route the recommended-answer shortcut. */
  recommendationShortcut?: boolean;
  /** Glance only: no plugin controls, outbound actions, URL previews or media hydration. */
  passive?: boolean;
  messageConversation?: MessageConversation;
  decorationSuppressed?: boolean;
  /** The edit backing the displayed content. */
  editedEvent?: MatrixEvent;
  unresolvedEdit?: MatrixEvent;
  passiveApprovals?: ToolCallMessage['passiveApprovals'];
  /** Disable RunErrorCard, fallback error stripping, and restart seams (e.g. search previews). */
  disableRunErrorUi?: boolean;
};

type Content = Record<string, unknown>;

/** One homeserver preview per link not handled by a plugin, requested as of the sent time. */
function UrlPreviewList({ urls, sentAt }: { urls: string[]; sentAt: number }) {
  const clientConfig = usePluginClientConfig();
  const matchMessageLink = useMessageLinkMatcher(registeredPlugins, clientConfig);
  const previewUrls = urls.filter((url) => !matchMessageLink(url));
  if (previewUrls.length === 0) return null;
  const cards = previewUrls.map((url) => (
    <UrlPreviewCard key={url} url={url} ts={sentAt} compact={previewUrls.length > 1} />
  ));
  return <UrlPreviewHolder>{cards}</UrlPreviewHolder>;
}

/**
 * The app's own rendering of one timeline event's body. MindRoom's renderer goes first (agent
 * replies, tool calls, approvals, summaries, long text); standard Matrix message types follow.
 */
function CoreMessageContent({
  mEvent,
  eventId,
  roomId,
  threadId,
  eventType,
  msgType,
  displayName,
  ts,
  edited,
  contentRevisionTs,
  content,
  mediaAutoLoad,
  autoPreview,
  groupedAttachment,
  withinFileGroup,
  owner,
  fallbackActions,
  albumMore,
  wrapFileCaption,
  wrapTextBody,
  urlPreview,
  outlineAttachment,
  canvasAsNotice,
  highlightRegex,
  htmlReactParserOptions,
  linkifyOpts,
  pendingSend,
  failedSend,
  hydrateLongText,
  readOnly,
  recommendationShortcut,
  passive,
  passiveApprovals,
  disableRunErrorUi,
  messageConversation,
  decorationSuppressed,
  editedEvent,
  unresolvedEdit,
  pluginEvent,
}: Omit<RenderMessageContentProps, 'getContent'> & {
  content: Content;
  pluginEvent?: PluginEvent;
  owner?: EventAttachmentOwner;
  fallbackActions?: ReactNode;
}) {
  const client = useMatrixClient();
  const viewerId = client.getUserId() ?? undefined;
  const type = isMsgType(msgType) ? msgType : undefined;
  const pluginFormattedBody = useMessageBodyFormatter(
    isTextMsgType(type) ? pluginEvent : undefined,
    viewerId
  );
  const fromMindroomAgent = isTrustedMindroomAgent(
    mEvent?.getSender(),
    viewerId,
    roomId ?? mEvent?.getRoomId()
  );
  // Agents stream by editing; their replies are not "edited" in the human sense.
  const agentManaged =
    fromMindroomAgent &&
    (hasMindroomAgentMessageMetadata(content) || isVisibleRouterVoiceEcho(content));
  const showEdited = !!edited && !agentManaged;

  // A reply shown outside its thread's view (Classic lists them in the order sent) still follows
  // its thread's choice of showing tool calls.
  // Pinned messages give no room; the event knows it.
  const toolEventId = eventId ?? mEvent?.getId();
  const toolThreadId = threadId ?? mEvent?.threadRootId;
  const toolRoomId = roomId ?? mEvent?.getRoomId();
  const toolSender = mEvent?.getSender();
  const toolCallMessage = useMemo(
    () => ({
      eventId: toolEventId,
      roomId: toolRoomId,
      threadId: toolThreadId,
      sender: toolSender,
      passive,
      passiveApprovals,
    }),
    [toolEventId, toolRoomId, toolThreadId, toolSender, passive, passiveApprovals]
  );

  if (mEvent && isPollStartEventType(eventType ?? mEvent.getType())) {
    return (
      <Suspense fallback={null}>
        <PollCard
          mEvent={mEvent}
          content={content}
          roomId={roomId}
          edited={showEdited}
          readOnly={readOnly}
          pendingSend={pendingSend}
          failedSend={failedSend}
        />
      </Suspense>
    );
  }

  // A call between people starts with MindRoom's row, shown as its latest edit has it: who is
  // in the call, Join and Transcript while live; how long it lasted once over.
  const callRow = !passive && fromMindroomAgent ? readCallRow(content) : undefined;
  if (callRow && mEvent) {
    return (
      <>
        <LazyCallRow mEvent={mEvent} row={callRow} body={content.body} />
        {fallbackActions}
      </>
    );
  }

  const renderUrlsPreview = urlPreview
    ? (urls: string[]) => <UrlPreviewList urls={urls} sentAt={ts} />
    : undefined;

  const revisionUnresolved =
    unresolvedEdit && (!editedEvent || isEventOrderedAfter(unresolvedEdit, editedEvent));
  const phase = messageConversation && readReplyPhase(content);
  const originalEventId = messageConversation && confirmedEventId(mEvent);
  const effectiveEventId =
    originalEventId && (editedEvent ? confirmedEventId(editedEvent) : originalEventId);
  const encryptedRevision = mEvent && (mEvent.isEncrypted?.() || editedEvent?.isEncrypted?.());
  const agentContent = renderAgentMessageContent({
    mEvent,
    attachmentOwner: owner,
    fromMindroomAgent,
    displayName,
    eventType,
    roomId,
    eventId,
    threadId,
    msgType,
    ts,
    edited: showEdited,
    contentRevisionTs,
    content,
    pluginFormattedBody,
    pendingSend,
    failedSend,
    highlightRegex,
    htmlReactParserOptions,
    linkifyOpts,
    renderUrlsPreview,
    wrapTextBody,
    hydrateLongText,
    canvasAsNotice,
    readOnly,
    recommendationShortcut,
    passive,
    disableRunErrorUi,
    decoration:
      !readOnly &&
      !passive &&
      !decorationSuppressed &&
      !pendingSend &&
      !failedSend &&
      !revisionUnresolved &&
      phase !== 'live' &&
      phase !== 'paused' &&
      effectiveEventId &&
      fromMindroomAgent &&
      messageConversation &&
      originalEventId &&
      pluginEvent?.roomId &&
      pluginEvent.type === 'm.room.message' &&
      (type === MsgType.Text || type === MsgType.File)
        ? {
            event: {
              ...pluginEvent,
              eventId: originalEventId,
              roomId: pluginEvent.roomId,
              effectiveEventId,
            },
            conversation: messageConversation,
            encryptedRevision:
              mEvent && encryptedRevision
                ? { original: mEvent, winner: editedEvent ?? mEvent, threadId }
                : undefined,
          }
        : undefined,
  });
  // An agent reply's tool rows find the approval cards MindRoom posted for its calls by its ID.
  if (agentContent !== undefined) {
    return (
      <ToolCallMessageContext value={toolCallMessage}>
        <ToolCallsFold>{agentContent}</ToolCallsFold>
        {/* Native paste cards already have Copy Link and Download. */}
        {(!isValidElement(agentContent) || agentContent.type !== PasteAttachmentContent) &&
          fallbackActions}
      </ToolCallMessageContext>
    );
  }

  const renderStateSuffix = getMessageStateSuffixRenderer({
    edited: showEdited,
    pendingSend,
    failedSend,
  });

  const renderBody = ({ body, customBody }: { body: string; customBody?: string }) => (
    <RenderBody
      body={body}
      customBody={customBody}
      highlightRegex={highlightRegex}
      linkifyOpts={linkifyOpts}
      htmlReactParserOptions={htmlReactParserOptions}
    />
  );

  const renderCaption = (wrapBody?: typeof wrapFileCaption) => {
    const caption = getMediaCaption(content);
    if (!caption) return null;
    return (
      <MText
        edited={showEdited}
        content={{ ...content, msgtype: MsgType.Text, body: caption }}
        findField="caption"
        renderBody={renderBody}
        renderStateSuffix={renderStateSuffix}
        renderUrlsPreview={renderUrlsPreview}
        wrapBody={wrapBody}
      />
    );
  };

  const renderFile = ({ autoPreview: auto = false, compact = true } = {}) => (
    <MFile
      content={content}
      outlined={outlineAttachment}
      compact={compact}
      withinFileGroup={compact && withinFileGroup}
      renderFileContent={({ size, ...file }, renderRow) => {
        const actions = <AttachmentActions {...file} filename={file.body} owner={owner} />;
        const isXlsx = isXlsxFile(file.body, file.mimeType);
        if (!isXlsx && isTextPreviewableFile(file.body, file.mimeType)) {
          return (
            <InlineFilePreview
              {...file}
              client={client}
              owner={owner}
              size={size}
              autoPreview={auto}
              renderRow={renderRow}
            >
              {actions}
            </InlineFilePreview>
          );
        }
        const viewerKey = () =>
          JSON.stringify([file.url, file.encInfo?.iv, file.encInfo?.hashes?.sha256, file.mimeType]);
        return renderRow(
          <FileContent
            mimeType={file.mimeType}
            renderAsPdfFile={() => (
              <ReadPdfFile
                key={viewerKey()}
                owner={owner}
                {...file}
                iconOnly
                renderViewer={(props) => <PdfViewer {...props} />}
              />
            )}
          >
            {isXlsx && (
              <ReadXlsxFile
                key={viewerKey()}
                owner={owner}
                {...file}
                iconOnly
                renderViewer={(props) => <AttachmentViewer {...props} />}
              />
            )}
            {actions}
          </FileContent>
        );
      }}
    />
  );

  const renderImageContent = (image: RenderImageContentArgs, style?: CSSProperties) => (
    <ImageContent
      {...image}
      attachmentKey={imageAttachmentKey(content)}
      style={style}
      showAttachmentShortcuts={eventType !== MessageEvent.Sticker}
      groupedAttachment={groupedAttachment}
      owner={owner}
      albumMore={albumMore}
      autoPlay={mediaAutoLoad}
      markedAsSpoiler={content[MEDIA_SPOILER_PROPERTY] === true}
      renderImage={(props) => <Image {...props} />}
    />
  );

  const withCaption = (media: ReactNode, wrapCaption?: typeof wrapFileCaption) => {
    const caption = renderCaption(wrapCaption);
    return (
      <Box direction="Column" gap="200">
        {media}
        {caption ??
          ((renderStateSuffix || showEdited) && (
            <span data-find-ignore="true">
              {renderStateSuffix ? renderStateSuffix() : <MessageEditedContent />}
            </span>
          ))}
      </Box>
    );
  };

  if (eventType === MessageEvent.Sticker) {
    return <MSticker content={content} renderImageContent={renderImageContent} />;
  }

  switch (type) {
    case MsgType.Image: {
      const photo = (
        <MImage
          key={imageAttachmentKey(content)}
          content={content}
          outlined={outlineAttachment}
          renderAsFile={() => renderFile({ compact: albumMore === undefined })}
          keepViewerOnFallback={!!albumMore}
          renderImageContent={renderImageContent}
        />
      );
      return albumMore === undefined ? withCaption(photo) : photo;
    }
    case MsgType.Video:
      return withCaption(
        <MVideo
          content={content}
          outlined={outlineAttachment}
          renderAsFile={renderFile}
          renderActions={
            groupedAttachment
              ? (video) => (
                  <Box alignItems="Center" gap="100">
                    <Text size="T200" truncate title={revealDirectionControls(video.body)}>
                      {revealDirectionControls(video.body)}
                    </Text>
                    <AttachmentActions {...video} filename={video.body} owner={owner} />
                  </Box>
                )
              : undefined
          }
          renderVideoContent={(video) => (
            <VideoContent
              {...video}
              autoPlay={mediaAutoLoad}
              markedAsSpoiler={content[MEDIA_SPOILER_PROPERTY] === true}
              owner={owner}
              renderThumbnail={
                video.info.thumbnail_url || video.info.thumbnail_file
                  ? () => (
                      <ThumbnailContent
                        info={video.info}
                        owner={owner}
                        renderImage={(src) => (
                          <Image src={src} alt={revealDirectionControls(video.body)} />
                        )}
                      />
                    )
                  : undefined
              }
              renderVideo={(props) => <Video {...props} />}
            />
          )}
        />
      );
    case MsgType.Audio:
      return withCaption(
        <MAudio
          content={content}
          owner={owner}
          outlined={outlineAttachment}
          renderAsFile={renderFile}
          showAttachmentLink={groupedAttachment}
        />
      );
    case MsgType.File:
      return withCaption(
        renderFile({ autoPreview: Boolean(autoPreview) && !outlineAttachment }),
        wrapFileCaption
      );
    case MsgType.Location:
      return <MLocation content={content} />;
    default:
      // Matrix 1.x leaves events the client cannot decrypt as `m.bad.encrypted` placeholders; an
      // event still of the encrypted type has not been decrypted yet.
      if (msgType === 'm.bad.encrypted') return <MBadEncrypted />;
      return eventType === 'm.room.encrypted' ? <MNotDecrypted /> : <UnsupportedContent />;
  }
}

function PassiveMessagePreview({ content }: { content: Content }) {
  const { t } = useTranslation();
  // The plain fallback can expose text the formatted body keeps hidden.
  const previewContent = getFormattedMessageBody(content) ? { msgtype: content.msgtype } : content;
  return (
    <Text size="T300" dir="auto">
      {getLocalizedThreadMessagePreviewText(previewContent, t) ?? t('thread.peekUnavailable')}
    </Text>
  );
}

/**
 * The body of one timeline event: a client plugin's rendering when one of its message renderers
 * takes the event (src/app/plugins/messageRenderers.ts), else the app's own.
 */
export function RenderMessageContent(props: RenderMessageContentProps) {
  const { mEvent, eventId, roomId, eventType, getContent, attachmentEdit, groupedAttachment } =
    props;
  const viewerId = useMatrixClient().getUserId() ?? undefined;
  useAgentTrustVersion(roomId ?? mEvent?.getRoomId());
  const content = getContent<Content>();
  const sender = mEvent?.getSender();
  const type = eventType ?? mEvent?.getType();
  const event: PluginEvent | undefined =
    sender && !props.passive
      ? {
          eventId: eventId ?? mEvent?.getId(),
          roomId: roomId ?? mEvent?.getRoomId(),
          type,
          sender,
          content: withoutEventNonce(content),
        }
      : undefined;
  const plugin = useMessageRenderer(event, viewerId);
  if (props.passive) {
    const { msgType } = props;
    const contentType = isMsgType(msgType) ? msgType : undefined;
    if (matchesEnum(type, MessageEvent.RoomMessageEncrypted) && msgType !== 'm.bad.encrypted') {
      return <MNotDecrypted />;
    }
    // A long-text file still uses its inline reply renderer (without fetching the sidecar).
    if (
      isPollStartEventType(type) ||
      matchesEnum(type, MessageEvent.Sticker) ||
      (!isTextMsgType(contentType) && (contentType !== MsgType.File || !getLongTextSource(content)))
    ) {
      return <PassiveMessagePreview content={content} />;
    }
  }
  const owner =
    mEvent && (groupedAttachment || attachmentEdit)
      ? getEventAttachmentOwnerForEdit(mEvent, attachmentEdit)
      : getEventAttachmentOwner(mEvent);
  // A replacement body hides the native media controls, and folded members have no own menu.
  const source = groupedAttachment && !props.passive ? readMediaSource(content) : undefined;
  const fallbackActions = !props.passive &&
    groupedAttachment &&
    (source || hasAttachmentLink(owner)) && (
      <Box alignItems="Center" gap="100" data-file-actions="">
        <AttachmentActions
          {...source}
          filename={readFileName(content) ?? ''}
          mimeType={FALLBACK_MIMETYPE}
          owner={owner}
        />
      </Box>
    );
  const core = (
    <CoreMessageContent
      {...props}
      {...(props.passive && { readOnly: true, urlPreview: false, hydrateLongText: false })}
      content={content}
      pluginEvent={event}
      owner={owner}
      fallbackActions={fallbackActions}
    />
  );
  return plugin && event ? (
    <PluginMessageContent
      {...plugin}
      event={event}
      fallback={core}
      wrapBody={props.wrapTextBody}
      fallbackActions={fallbackActions}
    />
  ) : (
    core
  );
}
