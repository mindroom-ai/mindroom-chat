import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { CSSProperties, ReactElement, ReactNode, lazy, Suspense, useMemo } from 'react';
import { MatrixEvent, MsgType } from 'matrix-js-sdk';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { Box, Text } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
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
  readFileName,
  readMediaSource,
} from './MsgTypeRenderers';
import { RenderBody } from './RenderBody';
import { FileDownloadButton } from './FileHeader';
import { AttachmentCopyLinkButton } from '../MessageCopyLinkItem';
import { FileContent, ReadPdfFile, isTextPreviewableFile } from './FileContent';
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
import type { IEncryptedFile, IImageInfo } from '../../matrix/types/common';
import { getMessageStateSuffixRenderer } from './messageStateSuffix';
import { getMediaCaption } from './bodyUrls';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { isVisibleRouterVoiceEcho } from '../../matrix/protocol/transcribingPlaceholder';
import { hasMindroomAgentMessageMetadata } from '../../matrix/protocol/agentIdentity';
import { MessageEvent } from '../../matrix/types/room';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { ToolCallsFold } from '../agent-run/ToolCallsFold';
import { readCallRow } from '../../matrix/protocol/callRow';
import { LazyCallRow } from '../../calls/transcription/LazyCallRow';
import { useMessageBodyFormatter } from '../../plugins/messageBodyFormatters';
import { useMessageLinkMatcher } from '../../plugins/messageLinks';
import {
  useMessageRenderer,
  type MatchedRenderer,
  type PluginEvent,
} from '../../plugins/messageRenderers';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { pluginFailure } from '../../plugins/pluginFailure';
import { registeredPlugins } from '../../plugins/registry';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { revealDirectionControls } from '../../ui/directional';
import { FALLBACK_MIMETYPE } from '../../lib/mimeTypes';
import { isPollStartEventType } from '../../event-store/polls/pollProtocol';

const PollCard = lazy(async () => ({ default: (await import('./PollCard')).PollCard }));

const MSG_TYPES: ReadonlySet<string> = new Set(Object.values(MsgType));

/** Whether `value`, an event's `msgtype`, is one the SDK names. */
const isMsgType = (value: string): value is MsgType => MSG_TYPES.has(value);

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
  workflowCardUpdatedAt?: number;
  pendingSend?: boolean;
  failedSend?: boolean;
  /** Load images and videos without a click. */
  mediaAutoLoad?: boolean;
  /** Open small text attachment previews automatically in the timeline. */
  autoPreview?: boolean;
  /** A member of a complete attachment send has no individual message menu. */
  groupedAttachment?: boolean;
  /** Fold a text file's caption separately from its drawer in the timeline. */
  wrapFileCaption?: (caption: ReactNode) => ReactNode;
  /** Fold plain timeline text without clipping the previews it renders below the body. */
  wrapTextBody?: (body: ReactNode) => ReactNode;
  /** Draw a hairline around attachments that sit on a surface of their own color. */
  outlineAttachment?: boolean;
  /** Shown in another thread's view (a fork's prefix): its cards offer no decisions there. */
  readOnly?: boolean;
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
  workflowCardUpdatedAt,
  getContent,
  mediaAutoLoad,
  autoPreview,
  groupedAttachment,
  wrapFileCaption,
  wrapTextBody,
  urlPreview,
  outlineAttachment,
  highlightRegex,
  htmlReactParserOptions,
  linkifyOpts,
  pendingSend,
  failedSend,
  hydrateLongText,
  readOnly,
  disableRunErrorUi,
  pluginEvent,
}: RenderMessageContentProps & { pluginEvent?: PluginEvent }) {
  const client = useMatrixClient();
  const viewerId = client.getUserId() ?? undefined;
  const content = pluginEvent?.content ?? getContent<Content>();
  const type = isMsgType(msgType) ? msgType : undefined;
  const isTextMsgType = type === MsgType.Text || type === MsgType.Notice || type === MsgType.Emote;
  const pluginFormattedBody = useMessageBodyFormatter(
    isTextMsgType ? pluginEvent : undefined,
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
    }),
    [toolEventId, toolRoomId, toolThreadId, toolSender]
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
  const callRow = fromMindroomAgent ? readCallRow(content) : undefined;
  if (callRow && mEvent) return <LazyCallRow mEvent={mEvent} row={callRow} body={content.body} />;

  const renderUrlsPreview = urlPreview
    ? (urls: string[]) => <UrlPreviewList urls={urls} sentAt={ts} />
    : undefined;

  const agentContent = renderAgentMessageContent({
    mEvent,
    fromMindroomAgent,
    displayName,
    eventType,
    roomId,
    eventId,
    threadId,
    msgType,
    ts,
    edited: showEdited,
    workflowCardUpdatedAt,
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
    readOnly,
    disableRunErrorUi,
  });
  // An agent reply's tool rows find the approval cards MindRoom posted for its calls by its ID.
  if (agentContent !== undefined) {
    return (
      <ToolCallMessageContext value={toolCallMessage}>
        <ToolCallsFold>{agentContent}</ToolCallsFold>
      </ToolCallMessageContext>
    );
  }

  const owner = getEventAttachmentOwner(mEvent);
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

  const renderFile = (auto = false) => (
    <MFile
      content={content}
      outlined={outlineAttachment}
      renderFileContent={({ size, ...file }, renderRow) => {
        const actions = (
          <>
            <AttachmentCopyLinkButton owner={owner} name={file.body} />
            <FileDownloadButton
              filename={file.body}
              mimeType={file.mimeType}
              url={file.url}
              encInfo={file.encInfo}
              owner={owner}
            />
          </>
        );
        if (isTextPreviewableFile(file.body, file.mimeType)) {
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
        return renderRow(
          <FileContent
            mimeType={file.mimeType}
            renderAsPdfFile={() => (
              <ReadPdfFile
                key={JSON.stringify([
                  file.url,
                  file.encInfo?.iv,
                  file.encInfo?.hashes?.sha256,
                  file.mimeType,
                ])}
                owner={owner}
                {...file}
                iconOnly
                renderViewer={(props) => <PdfViewer {...props} />}
              />
            )}
          >
            {actions}
          </FileContent>
        );
      }}
    />
  );

  const renderImageContent = (
    image: RenderImageContentArgs & { style?: CSSProperties; showAttachmentShortcuts?: boolean }
  ) => (
    <ImageContent
      {...image}
      owner={owner}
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
      const file = content.file as IEncryptedFile | undefined;
      const info = content.info as IImageInfo | undefined;
      // Attachment changes reset load, viewer and spoiler state; caption changes do not.
      const imageKey = JSON.stringify([
        content.url,
        file?.url,
        file?.iv,
        file?.hashes?.sha256,
        info?.thumbnail_url,
        info?.thumbnail_file?.url,
        info?.thumbnail_file?.iv,
        info?.mimetype,
        content[MEDIA_SPOILER_PROPERTY] === true,
      ]);
      return withCaption(
        <MImage
          key={imageKey}
          content={content}
          outlined={outlineAttachment}
          renderAsFile={renderFile}
          renderImageContent={(image, style) =>
            renderImageContent({ ...image, style, showAttachmentShortcuts: true })
          }
        />
      );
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
                    <AttachmentCopyLinkButton owner={owner} name={video.body} />
                    <FileDownloadButton
                      filename={video.body}
                      url={video.url}
                      encInfo={video.encInfo}
                      mimeType={video.mimeType}
                      owner={owner}
                    />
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
      return withCaption(renderFile(Boolean(autoPreview) && !outlineAttachment), wrapFileCaption);
    case MsgType.Location:
      return <MLocation content={content} />;
    default:
      // Matrix 1.x leaves events the client cannot decrypt as `m.bad.encrypted` placeholders; an
      // event still of the encrypted type has not been decrypted yet.
      if (msgType === 'm.bad.encrypted') return <MBadEncrypted />;
      return eventType === 'm.room.encrypted' ? <MNotDecrypted /> : <UnsupportedContent />;
  }
}

/** A client plugin's rendering of a message; if it fails, `fallback` (core's) shows instead. */
function PluginMessageContent({
  tag,
  renderer: { Component },
  event,
  fallback,
  wrapBody,
  actions,
}: MatchedRenderer & {
  event: PluginEvent;
  fallback: ReactElement;
  actions?: ReactNode;
  wrapBody?: RenderMessageContentProps['wrapTextBody'];
}) {
  const body = <Component event={event} />;
  return (
    <ErrorBoundary
      fallbackRender={() => fallback}
      // After a failure the plugin tries again once another renderer or other content comes along,
      // as a reply streams in, not each time the timeline draws the same message again.
      resetKeys={[Component, JSON.stringify(event.content)]}
      onError={(thrown: unknown, info) => {
        // eslint-disable-next-line no-console
        console.error(`[plugin ${tag}] failed to render a message; core renders it`, thrown);
        reportBoundaryError(pluginFailure(tag, thrown), info.componentStack);
      }}
    >
      {wrapBody ? wrapBody(body) : body}
      {actions}
    </ErrorBoundary>
  );
}

/** A plugin supplies the body, but grouped members still need the host's actions. */
function GroupedPluginAttachmentActions({
  content,
  mEvent,
}: {
  content: Content;
  mEvent?: MatrixEvent;
}) {
  const owner = getEventAttachmentOwner(mEvent);
  const filename = readFileName(content) ?? '';
  const source = readMediaSource(content);
  return (
    <Box alignItems="Center" gap="100">
      <AttachmentCopyLinkButton owner={owner} name={filename} />
      {source && (
        <FileDownloadButton
          {...source}
          owner={owner}
          filename={filename}
          mimeType={FALLBACK_MIMETYPE}
        />
      )}
    </Box>
  );
}

/**
 * The body of one timeline event: a client plugin's rendering when one of its message renderers
 * takes the event (src/app/plugins/messageRenderers.ts), else the app's own.
 */
export function RenderMessageContent(props: RenderMessageContentProps) {
  const { mEvent, eventId, roomId, eventType, getContent } = props;
  const viewerId = useMatrixClient().getUserId() ?? undefined;
  useAgentTrustVersion(roomId ?? mEvent?.getRoomId());
  const sender = mEvent?.getSender();
  const event: PluginEvent | undefined = sender
    ? {
        eventId: eventId ?? mEvent?.getId(),
        roomId: roomId ?? mEvent?.getRoomId(),
        type: eventType ?? mEvent?.getType(),
        sender,
        content: getContent<Content>(),
      }
    : undefined;
  const plugin = useMessageRenderer(event, viewerId);
  const core = <CoreMessageContent {...props} pluginEvent={event} />;
  return plugin && event ? (
    <PluginMessageContent
      {...plugin}
      event={event}
      fallback={core}
      wrapBody={props.wrapTextBody}
      actions={
        props.groupedAttachment && (
          <GroupedPluginAttachmentActions content={event.content} mEvent={mEvent} />
        )
      }
    />
  ) : (
    core
  );
}
