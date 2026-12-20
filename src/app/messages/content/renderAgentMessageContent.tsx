import {
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { MsgType, RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { Box, Icon, Icons, Spinner, Text as FText, config } from 'folds';
import type { ChildNode } from 'domhandler';
import { domToReact, type HTMLReactParserOptions } from 'html-react-parser';
import { isEventId } from '../../lib/matrixIds';
import {
  resolveHtmlReactParserOptions,
  type HtmlReactParserOptionsSource,
} from '../../rich-text/htmlReactParserOptions';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import {
  getEventAttachmentOwner,
  type EventAttachmentOwner,
} from '../../matrix/protocol/eventAttachments';
import { isMindroomAgentUserId } from '../../matrix/protocol/agentIdentity';
import { INLINE_MEDIA_CONTENT_KEY, readInlineMedia } from '../../matrix/protocol/inlineMedia';
import { COMPACTIONS_CONTENT_KEY, readReplyCompactions } from '../../matrix/protocol/compactions';
import { MEmote, MNotice, MText } from './MsgTypeRenderers';
import { getFormattedMessageBody } from './bodyUrls';
import { RenderBody } from './RenderBody';
import { useBodySanitizeOptions } from './useBodySanitizeOptions';
import { BrokenContent } from './BrokenContent';
import { useToolTraceMarkerParserOptions } from '../html/HtmlBlocks';
import { projectChronologicalMessageDom } from '../html/chronologicalMessageDom';
import { hasRoomMention } from '../html/roomMentions';
import { ChronologicalRoom } from '../layout/chronologicalRoom';
import type { ToolMetadataStatus } from '../../matrix/protocol/toolTrace';
import {
  getAiRunInfo,
  isAiRunStreaming,
  isFinishedAgentReply,
  readReplyPhase,
} from '../../matrix/protocol/aiRun';
import { withTextBodyHtmlFallback } from './textBodyHtmlFallback';
import type { LongTextSource } from '../../matrix/protocol/longText';
import { getRenderableLongTextSource } from './renderableLongText';
import { useResolvedMessageContent } from './useResolvedMessageContent';
import { PasteAttachmentContent } from './PasteAttachmentContent';
import { ThinkingPlaceholder } from '../agent-run/ThinkingPlaceholder';
import { ReplyReasoning } from '../agent-run/Reasoning';
import { FinishedWorkFold } from '../agent-run/FinishedWorkFold';
import { RestartSeam, RunErrorCard } from '../agent-run/RunErrorCard';
import { stripTrailingRunErrorText } from '../agent-run/runErrorHtml';
import { prepareAgentReplyDom } from '../agent-run/replyDom';
import { firstCanvasSlotIndex, getReplySlot, parseRenderedHtml } from '../agent-run/replyDomNodes';
import { splitFinishedWorkDom } from '../agent-run/finishedWorkSplit';
import { LIVE_COMPACTIONS_KEY } from '../live/useLiveReplyContent';
import { TranscribingPlaceholder } from '../agent-run/TranscribingPlaceholder';
import { ThreadSummaryCard } from '../thread-summary/ThreadSummaryCard';
import { ToolApprovalCard } from '../../approvals/ToolApprovalCard';
import { SecretRequestCard } from '../../approvals/SecretRequestCard';
import { useSecretRequestWaiting } from '../inlineSecretRequests';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { renderStreamingIndicator } from '../agent-run/StreamingIndicator';
import { isThinkingPlaceholderBody } from '../../matrix/protocol/thinkingPlaceholder';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { getPasteAttachmentFile } from '../../matrix/protocol/pasteAttachmentMarker';
import {
  MINDROOM_TOOL_APPROVAL_EVENT,
  parseToolApprovalContent,
} from '../../matrix/protocol/toolApproval';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { parseSecretRequestContent } from '../../matrix/protocol/secretRequest';
import {
  parseWorkflowRunCard,
  parseWorkflowRunQuestion,
} from '../../matrix/protocol/workflowRunContent';
import { WorkflowQuestionCard } from '../workflow-run/WorkflowQuestionCard';
import { WorkflowRunCard } from '../workflow-run/WorkflowRunCard';
import { workflowRunCardUpdatedAt } from '../workflow-run/workflowRunLabels';
import { readAgentNoticeMarker } from '../agentNoticeMarker';
import { readTriggerHealth } from '../../matrix/protocol/triggerHealth';
import { TriggerHealthNotice } from '../TriggerHealthNotice';
import { readTriggerWake } from '../../matrix/protocol/triggerWake';
import { readTodoPoke } from '../../matrix/protocol/todoPoke';
import { TriggerWakeMarker } from '../TriggerWakeMarker';
import { TodoPokeMarker } from '../TodoPokeMarker';
import { getMessageStateSuffixRenderer } from './messageStateSuffix';
import { InlineCanvasAnswerSlot, InlineCanvasFrame } from '../canvas/InlineCanvasFrame';
import { InlineCanvasPlacementContext } from '../canvas/inlineCanvasPlacement';
import { ChatUiActionButton } from '../../ui-actions/ChatUiActionButton';
import { CHAT_UI_ACTION_KEY, readCanvasNoticeTitle } from '../../matrix/protocol/chatUiProtocol';
import {
  CANVAS_RESPONSE_KEY,
  readCanvasResponse,
  readCanvasSidecarResponse,
} from '../canvas/canvasMessages';
import { CanvasResponseReceipt } from '../canvas/CanvasResponseReceipt';
import { readCallTranscript } from '../../matrix/protocol/callTranscript';
import { CallTranscriptCard } from './CallTranscriptCard';
import { readInteractiveQuestion } from '../../matrix/protocol/interactiveQuestion';
import { QuestionCard } from '../question/QuestionCard';
import { ownDirectionLine } from '../../ui/directional';
import type { AnswerDecoration } from './DecoratedAnswer';
import { matchesEnum } from '../../lib/matchesEnum';

const useStableJson = <T,>(value: T | undefined): T | undefined => {
  const key = value === undefined ? undefined : JSON.stringify(value);
  return useMemo(() => (key === undefined ? undefined : (JSON.parse(key) as T)), [key]);
};

const withoutCompactions = (content: Record<string, unknown>): Record<string, unknown> => {
  if (!(COMPACTIONS_CONTENT_KEY in content) && !(LIVE_COMPACTIONS_KEY in content)) return content;
  const { [COMPACTIONS_CONTENT_KEY]: _list, [LIVE_COMPACTIONS_KEY]: _live, ...rest } = content;
  return rest;
};

const hasActiveReading = (body: HTMLDivElement | null): boolean => {
  if (!body) return false;
  const doc = body.ownerDocument;
  if (body.contains(doc.activeElement)) return true;
  // An open disclosure does not necessarily have focus or a captured opener.
  if (body.querySelector('[aria-expanded="true"], details[open]')) return true;
  const selection = doc.getSelection();
  if (!selection) return false;
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (!range.collapsed && range.intersectsNode(body)) return true;
  }
  return false;
};

export type RenderAgentMessageContentOptions = {
  mEvent?: MatrixEvent;
  attachmentOwner?: EventAttachmentOwner;
  /** Whether the sender is a MindRoom account on the viewer's homeserver. */
  fromMindroomAgent?: boolean;
  displayName: string;
  eventType?: string;
  roomId?: string;
  eventId?: string;
  threadId?: string;
  msgType: string;
  ts?: number;
  edited?: boolean;
  contentRevisionTs?: number;
  content: Record<string, unknown>;
  pluginFormattedBody?: string;
  decoration?: AnswerDecoration;
  pendingSend?: boolean;
  failedSend?: boolean;
  highlightRegex?: RegExp;
  htmlReactParserOptions: HTMLReactParserOptions; // turns formatted_body HTML into React nodes
  linkifyOpts: LinkifyOpts; // links bare URLs in plain-text bodies
  renderUrlsPreview?: (urls: string[]) => ReactNode;
  wrapTextBody?: (body: ReactNode) => ReactNode;
  hydrateLongText?: boolean;
  canvasAsNotice?: boolean;
  /** Shown in another thread's view (a fork's prefix): its cards offer no decisions there. */
  readOnly?: boolean;
  recommendationShortcut?: boolean;
  passive?: boolean;
  /** Disable RunErrorCard, fallback error stripping, and restart seams (e.g. search previews). */
  disableRunErrorUi?: boolean;
};

const canShowRunFeedback = (options: RenderAgentMessageContentOptions) =>
  !!options.fromMindroomAgent && !options.disableRunErrorUi && options.highlightRegex === undefined;

/** Renders the error card outside MessageTextBody, but before any URL previews. */
const renderRunErrorCard = (
  options: RenderAgentMessageContentOptions,
  bodyContent: Record<string, unknown>
): ReactNode => {
  if (!canShowRunFeedback(options)) return null;
  const aiRun = getAiRunInfo(bodyContent) ?? getAiRunInfo(options.content);
  return aiRun?.error ? (
    <RunErrorCard
      key={JSON.stringify([aiRun.runId, aiRun.error.action])}
      error={aiRun.error}
      aiRun={aiRun}
      mEvent={options.mEvent}
      roomId={options.roomId ?? options.mEvent?.getRoomId()}
      threadId={options.threadId}
      readOnly={options.readOnly}
      linkifyOpts={options.linkifyOpts}
    />
  ) : null;
};

type AgentRenderBodyProps = {
  options: RenderAgentMessageContentOptions;
  body: string;
  parsedDom?: readonly ChildNode[];
  decoration?: AnswerDecoration;
  markerContent: Record<string, unknown>;
  metadataStatus?: ToolMetadataStatus;
  hasSlots: boolean;
  renderQuestionCard?: (showText: boolean) => JSX.Element;
  canvases?: ReadonlyMap<string, MatrixEvent>;
};

/** A body with MindRoom's markers and reply slots, parsed again only when that message changes. */
function AgentRenderBody({
  options,
  body,
  parsedDom,
  decoration,
  markerContent,
  metadataStatus,
  hasSlots,
  renderQuestionCard,
  canvases,
}: AgentRenderBodyProps) {
  const { mEvent, fromMindroomAgent = false, htmlReactParserOptions } = options;
  const rawInlineMedia = markerContent[INLINE_MEDIA_CONTENT_KEY];
  const inlineMedia = useMemo(() => {
    const entries = readInlineMedia(rawInlineMedia);
    return entries ? { entries, owner: getEventAttachmentOwner(mEvent) } : undefined;
  }, [rawInlineMedia, mEvent]);
  const toolOptions = useToolTraceMarkerParserOptions(
    htmlReactParserOptions,
    markerContent,
    metadataStatus,
    fromMindroomAgent || !mEvent
  );
  const parserOptions = useMemo<HtmlReactParserOptionsSource>(() => {
    if (!hasSlots) return toolOptions;
    return () => {
      const resolved = resolveHtmlReactParserOptions(toolOptions);
      return {
        ...resolved,
        replace: (domNode, index) => {
          const slot = getReplySlot(domNode);
          if (slot?.kind === 'canvas') {
            if (canvases?.has(slot.eventId))
              return (
                <InlineCanvasAnswerSlot
                  eventId={slot.eventId}
                  label={slot.label}
                  fallback={domToReact([domNode], resolved)}
                />
              );
          } else if (slot) {
            return slot.kind === 'restartSeam' ? (
              <RestartSeam count={slot.count} />
            ) : (
              (renderQuestionCard?.(true) ?? null)
            );
          }
          return resolved.replace?.(domNode, index);
        },
      };
    };
  }, [hasSlots, toolOptions, renderQuestionCard, canvases]);

  return (
    <RenderBody
      body={body}
      roomMention={hasRoomMention(markerContent)}
      parsedDom={parsedDom}
      answerDecoration={decoration}
      highlightRegex={options.highlightRegex}
      linkifyOpts={options.linkifyOpts}
      inlineMedia={inlineMedia}
      htmlReactParserOptions={parserOptions}
    />
  );
}

type AgentReplyBodyProps = {
  options: RenderAgentMessageContentOptions;
  bodyContent: Record<string, unknown>;
  plainBody?: string;
  customBody?: string;
  thinkingPlaceholder?: ReactNode;
  metadataStatus?: ToolMetadataStatus;
  canFold?: boolean;
  foldCompactions?: boolean;
  allowFallback?: boolean;
  allowRunError?: boolean;
  decoration?: AnswerDecoration;
  canvasBody?: 'ready' | 'loading';
};

/**
 * Single-sanitize, single-parse agent reply body with 2-layer memoization and a fixed 2-slot
 * FootnoteScopeProvider so thinking, tool disclosures, and late questions keep tree identity.
 */
function AgentReplyBody({
  options,
  bodyContent,
  plainBody,
  customBody,
  thinkingPlaceholder,
  metadataStatus,
  canFold = true,
  foldCompactions = false,
  allowFallback = true,
  allowRunError = true,
  decoration,
  canvasBody,
}: AgentReplyBodyProps) {
  const {
    mEvent,
    fromMindroomAgent = false,
    content: outerContent,
    htmlReactParserOptions,
  } = options;
  const renderableContent =
    customBody === undefined && allowFallback && plainBody !== undefined
      ? withTextBodyHtmlFallback({ ...bodyContent, body: plainBody }, fromMindroomAgent)
      : bodyContent;
  const html =
    customBody ??
    (allowFallback && typeof renderableContent.formatted_body === 'string'
      ? renderableContent.formatted_body
      : undefined);

  const toolMessage = useContext(ToolCallMessageContext);
  const waiting = useSecretRequestWaiting(options.passive ? undefined : toolMessage?.eventId);
  const sanitizeOptions = useBodySanitizeOptions();
  const { htmlparser2 } = htmlReactParserOptions;

  // Layer 1: sanitize and parse the reply HTML ONCE.
  const canonicalDom = useMemo(
    () =>
      html
        ? parseRenderedHtml(sanitizeCustomHtml(html, sanitizeOptions), { htmlparser2 })
        : undefined,
    [html, sanitizeOptions, htmlparser2]
  );

  const foldEventId = options.eventId ?? mEvent?.getId();
  const foldsWork = fromMindroomAgent && options.highlightRegex === undefined;
  const finalEditTs = mEvent?.replacingEvent()?.getTs();
  const workDurationMs =
    finalEditTs === undefined || mEvent === undefined ? undefined : finalEditTs - mEvent.getTs();
  const shouldFold =
    foldsWork &&
    foldEventId !== undefined &&
    isFinishedAgentReply(outerContent) &&
    canFold &&
    !waiting &&
    !thinkingPlaceholder;

  const runErrorEnabled = allowRunError && canShowRunFeedback(options);
  const runError = useStableJson(
    runErrorEnabled
      ? (getAiRunInfo(renderableContent) ?? getAiRunInfo(outerContent))?.error
      : undefined
  );
  const question = useStableJson(
    fromMindroomAgent && mEvent
      ? readInteractiveQuestion(outerContent, mEvent.getOriginalContent())
      : undefined
  );
  const renderQuestionCard = useMemo(
    () =>
      question && mEvent
        ? (showText: boolean) => (
            <QuestionCard
              question={question}
              mEvent={mEvent}
              roomId={options.roomId ?? mEvent.getRoomId()}
              threadId={options.threadId}
              askedAt={options.contentRevisionTs}
              readOnly={options.readOnly}
              recommendationShortcut={options.recommendationShortcut}
              passive={options.passive}
              showText={showText}
            />
          )
        : undefined,
    [
      question,
      mEvent,
      options.roomId,
      options.threadId,
      options.contentRevisionTs,
      options.readOnly,
      options.recommendationShortcut,
      options.passive,
    ]
  );

  const placement = useContext(InlineCanvasPlacementContext);
  const roomId = mEvent?.getRoomId();
  const canvases =
    canvasBody &&
    foldsWork &&
    !options.readOnly &&
    !options.passive &&
    mEvent?.getId() === foldEventId &&
    foldEventId &&
    !mEvent?.isRedacted()
      ? placement?.byReply.get(foldEventId)
      : undefined;
  const canvasTargets = useMemo(
    () => (roomId && canvases && canvasBody === 'ready' ? { roomId, ids: canvases } : undefined),
    [roomId, canvases, canvasBody]
  );

  // Layer 2: DOM-native structural transforms on the cached canonical DOM.
  const prepared = useMemo(
    () =>
      canonicalDom
        ? prepareAgentReplyDom({
            canonicalDom,
            runErrorEnabled,
            runError,
            question,
            canvases: canvasTargets,
          })
        : undefined,
    [canonicalDom, runErrorEnabled, runError, question, canvasTargets]
  );
  // A same-owner sidecar preview is not a new answer (or a source of binding authority).
  const lastPlaced = useRef<{ id: string; plan: NonNullable<typeof prepared> }>(undefined);
  const last = lastPlaced.current;
  const plan =
    canvasBody === 'loading' && canvases && last && last.id === foldEventId ? last.plan : prepared;
  useLayoutEffect(() => {
    if (canvasBody !== 'loading') {
      lastPlaced.current =
        prepared?.canvasPlaced && foldEventId ? { id: foldEventId, plan: prepared } : undefined;
    }
  }, [canvasBody, foldEventId, prepared]);
  // Project the whole body before dividing it into work and answer, so both branches agree.
  const chronological = useContext(ChronologicalRoom);
  const mentionBody = hasRoomMention(renderableContent) ? plainBody : undefined;
  const displayDom = useMemo(
    () =>
      plan &&
      (chronological ? projectChronologicalMessageDom(plan.nodes, mentionBody) : plan.nodes),
    [plan, chronological, mentionBody]
  );
  const compactionsForFold =
    !foldCompactions || question
      ? undefined
      : (renderableContent[LIVE_COMPACTIONS_KEY] ?? renderableContent[COMPACTIONS_CONTENT_KEY]);
  const fold = useMemo(() => {
    if (!shouldFold || !displayDom || plan?.bodyEmpty) return undefined;
    const compactions = readReplyCompactions(compactionsForFold);
    return splitFinishedWorkDom(
      displayDom,
      htmlReactParserOptions,
      compactions.every(({ status }) => status === 'success') ? compactions : []
    );
  }, [shouldFold, displayDom, plan?.bodyEmpty, htmlReactParserOptions, compactionsForFold]);
  const canvasStart = displayDom ? firstCanvasSlotIndex(displayDom) : -1;

  const plainStripped =
    canonicalDom === undefined && runErrorEnabled && runError && plainBody !== undefined
      ? stripTrailingRunErrorText(plainBody, runError)
      : undefined;
  const bodyEmpty = plan
    ? plan.bodyEmpty
    : Boolean(plainStripped?.stripped && plainStripped.body === '');
  const reasoningContent =
    fromMindroomAgent && !options.passive
      ? renderableContent
      : withoutCompactions(renderableContent);

  const renderDom = (
    nodes: readonly ChildNode[] | undefined,
    answerDecoration?: AnswerDecoration
  ): ReactNode => {
    if (thinkingPlaceholder !== undefined) return thinkingPlaceholder;
    if (bodyEmpty) return null;
    return (
      <AgentRenderBody
        options={options}
        body={plainStripped?.body ?? plainBody ?? ''}
        parsedDom={nodes}
        decoration={answerDecoration}
        markerContent={renderableContent}
        metadataStatus={metadataStatus}
        hasSlots={plan?.hasSlots ?? false}
        renderQuestionCard={plan?.questionPlaced ? renderQuestionCard : undefined}
        canvases={canvases}
      />
    );
  };

  const renderAnswer = (nodes: readonly ChildNode[] | undefined) =>
    renderDom(
      nodes,
      decoration && (nodes !== displayDom || question || runError)
        ? { ...decoration, canReplaceWholeAnswer: false }
        : decoration
    );
  const split = fold?.split;
  return (
    <FootnoteScopeProvider>
      <ReplyReasoning
        content={reasoningContent}
        html={bodyEmpty ? undefined : html}
        parsedDom={bodyEmpty ? undefined : plan?.nodes}
        toolCallIndexes={fold?.toolCallIndexes}
        htmlReactParserOptions={htmlReactParserOptions}
      >
        {(wrapBody) => {
          if (!foldsWork || foldEventId === undefined) return wrapBody(renderAnswer(displayDom));
          // Work and answer share reasoning anchors. The placed answer stays in the second
          // sibling slot when the work becomes foldable, so its running iframe is not moved.
          return (
            <FinishedWorkFold
              foldKey={`finished-work:${foldEventId}`}
              durationMs={workDurationMs}
              whole={
                !split && (
                  <>
                    {wrapBody(
                      canvasStart < 0
                        ? renderAnswer(displayDom)
                        : renderDom(displayDom?.slice(0, canvasStart))
                    )}
                    {canvasStart >= 0 && renderAnswer(displayDom?.slice(canvasStart))}
                  </>
                )
              }
              folded={
                split && {
                  work: wrapBody(renderDom(split.work)),
                  answer: renderAnswer(split.answer),
                }
              }
            />
          );
        }}
      </ReplyReasoning>
      {!plan?.questionPlaced && renderQuestionCard ? renderQuestionCard(false) : null}
    </FootnoteScopeProvider>
  );
}

type AgentTextKind = 'text' | 'emote' | 'notice';

type AgentTextMessageProps = {
  options: RenderAgentMessageContentOptions;
  kind: AgentTextKind;
  isFileMessage: boolean;
  renderableContent: Record<string, unknown>;
  longTextSource?: LongTextSource;
  isStreaming: boolean;
};

/**
 * Unified text/notice/emote/long-text renderer. Keeps one tree across streaming edits and
 * sidecar hydration, using the resolved body to decide whether to show the thinking placeholder.
 */
function AgentTextMessage({
  options,
  kind,
  isFileMessage,
  renderableContent,
  longTextSource,
  isStreaming,
}: AgentTextMessageProps) {
  const { mEvent, fromMindroomAgent = false, content: outerContent } = options;
  const { t } = useTranslation();
  const resolved = useResolvedMessageContent({
    outerContent,
    content: renderableContent,
    longTextSource,
    fromMindroomAgent,
    namedAsAgent: mEvent ? isMindroomAgentUserId(mEvent.getSender()) : fromMindroomAgent,
    hydrate: options.hydrateLongText ?? true,
    readCachedOnly: options.passive,
  });
  const trackInteraction = fromMindroomAgent && !options.passive && !options.highlightRegex;
  const readyToFoldCompactions =
    trackInteraction && resolved.canFold && isFinishedAgentReply(outerContent);
  const outerPhase = readReplyPhase(outerContent);
  const ended = trackInteraction && outerPhase === 'ended';
  const bodyRef = useRef<HTMLDivElement>(null);
  const interaction = useRef<Element | 'scroll' | null>(null);
  const [foldCompactions, setFoldCompactions] = useState(readyToFoldCompactions);
  useLayoutEffect(() => {
    if (!ended) interaction.current = null; // A regenerated run starts fresh.
    if (!readyToFoldCompactions) setFoldCompactions(false);
    // Check the still-mounted body when folding first becomes possible, including hydration.
    else if (
      interaction.current !== 'scroll' &&
      !interaction.current?.isConnected &&
      !hasActiveReading(bodyRef.current)
    ) {
      setFoldCompactions(true);
    }
  }, [ended, readyToFoldCompactions]);
  const markInteraction = ({ currentTarget, target, type }: SyntheticEvent<HTMLDivElement>) => {
    if (readyToFoldCompactions || interaction.current === 'scroll') return;
    if (type === 'scroll') {
      interaction.current = 'scroll';
      return;
    }
    const opener = target instanceof Element ? target.closest('button, a, [role="button"]') : null;
    // Portal events must not replace the opener; disclosures are checked live.
    if (opener && currentTarget.contains(opener) && !opener.hasAttribute('aria-expanded')) {
      interaction.current = opener;
    }
  };

  const isThinkingPlaceholder =
    kind !== 'emote' && isStreaming && isThinkingPlaceholderBody(resolved.content);
  const callTranscript = useMemo(
    () =>
      !options.passive && fromMindroomAgent ? readCallTranscript(resolved.content) : undefined,
    [options.passive, fromMindroomAgent, resolved.content]
  );

  if (!options.passive && longTextSource && isFileMessage && outerContent[CANVAS_RESPONSE_KEY]) {
    const receipt = readCanvasSidecarResponse(
      resolved.rawHydratedContent,
      outerContent['m.relates_to']
    );
    if (receipt) {
      return (
        <CanvasResponseReceipt
          receipt={receipt}
          delivered={!options.pendingSend && !options.failedSend}
          renderStateSuffix={getMessageStateSuffixRenderer(options)}
        />
      );
    }
  }

  if (!options.passive && !options.highlightRegex && fromMindroomAgent && kind !== 'emote') {
    const roomId = options.roomId ?? mEvent?.getRoomId();
    const triggerHealth = readTriggerHealth(resolved.content);
    if (triggerHealth) return <TriggerHealthNotice health={triggerHealth} roomId={roomId} />;
    const triggerWake = readTriggerWake(resolved.content);
    if (triggerWake) {
      return (
        <TriggerWakeMarker wake={triggerWake} ts={options.ts ?? mEvent?.getTs()} roomId={roomId} />
      );
    }
    const todoPoke = readTodoPoke(resolved.content);
    if (todoPoke) {
      return (
        <TodoPokeMarker
          poke={todoPoke}
          ts={options.ts ?? mEvent?.getTs()}
          senderDisplayName={options.displayName}
          senderId={mEvent?.getSender()}
        />
      );
    }
  }

  const resolvedPhase = longTextSource && readReplyPhase(resolved.content);
  let decoration =
    !isStreaming &&
    outerPhase !== 'live' &&
    outerPhase !== 'paused' &&
    resolved.isCompleteContent &&
    resolvedPhase !== 'live' &&
    resolvedPhase !== 'paused' &&
    !(longTextSource && isAiRunStreaming(resolved.content))
      ? options.decoration
      : undefined;
  if (decoration && longTextSource) {
    const {
      body: _body,
      format: _format,
      formatted_body: _html,
      ...outer
    } = decoration.event.content;
    const { body, format, formatted_body } = resolved.content;
    decoration = {
      ...decoration,
      event: {
        ...decoration.event,
        content: {
          ...outer,
          ...(body !== undefined && { body }),
          ...(format !== undefined && { format }),
          ...(formatted_body !== undefined && { formatted_body }),
        },
      },
    };
  }

  const textProps = {
    edited: isThinkingPlaceholder ? undefined : options.edited,
    renderStateSuffix: getMessageStateSuffixRenderer({
      ...options,
      renderStateSuffix:
        isStreaming && !isThinkingPlaceholder ? renderStreamingIndicator : undefined,
    }),
    content: resolved.content,
    // Match timeline fold detection on the sent event, not HTML supplied by a plugin or renderer.
    // A sidecar already owns its fold and has its own message body after hydration.
    previewContent: longTextSource ? undefined : outerContent,
    renderBody: isThinkingPlaceholder
      ? () => (
          // In the reply's own tree, so its reasoning stays as the first text replaces this.
          <AgentReplyBody
            options={options}
            bodyContent={resolved.content}
            thinkingPlaceholder={<ThinkingPlaceholder startedAt={mEvent?.getTs()} />}
            canFold={false}
            allowFallback={false}
          />
        )
      : (props: { body: string; customBody?: string }) => (
          <AgentReplyBody
            options={options}
            bodyContent={resolved.content}
            plainBody={props.body}
            customBody={props.customBody}
            canFold={resolved.canFold}
            foldCompactions={foldCompactions}
            decoration={decoration}
            metadataStatus={resolved.toolMetadataStatus}
            allowFallback={!longTextSource}
            canvasBody={
              longTextSource &&
              resolved.toolMetadataStatus === 'loading' &&
              !resolved.isCompleteContent
                ? 'loading'
                : (!longTextSource || resolved.isCompleteContent) &&
                    getFormattedMessageBody(longTextSource ? resolved.content : outerContent)
                  ? 'ready'
                  : undefined
            }
          />
        ),
    renderAfterBody: renderRunErrorCard(options, resolved.content),
    wrapBody: options.wrapTextBody,
    // React capture follows the reply tree, including portals and non-bubbling scrolls.
    bodyProps: trackInteraction
      ? {
          ref: bodyRef,
          onClickCapture: markInteraction,
          onKeyDownCapture: (event: KeyboardEvent<HTMLDivElement>) => {
            if (
              (event.key === 'Enter' || event.key === ' ') &&
              event.target instanceof Element &&
              event.target.getAttribute('role') === 'button'
            ) {
              markInteraction(event);
            }
          },
          onAuxClickCapture: markInteraction,
          onContextMenuCapture: markInteraction,
          onScrollCapture: markInteraction,
        }
      : undefined,
    renderUrlsPreview:
      isThinkingPlaceholder || resolved.toolMetadataStatus === 'loading'
        ? undefined
        : options.renderUrlsPreview,
  };

  const textElement = (
    <>
      {kind === 'emote' ? (
        <MEmote displayName={options.displayName} {...textProps} />
      ) : (
        <MText {...textProps} notice={isThinkingPlaceholder ? false : undefined} />
      )}
      {resolved.showLoadingIndicator && (
        <Box alignItems="Center" gap="100" style={{ marginTop: config.space.S100 }}>
          <Spinner size="100" variant="Secondary" />
          <FText size="T200">
            {t('mindroomUi.messages.mindroomLongTextText.loadingFullResponse')}
          </FText>
        </Box>
      )}
    </>
  );

  const sourceEventId = callTranscript && mEvent && !mEvent.status ? mEvent.getId() : undefined;
  // Search renders a standalone edit under the original message's ID.
  const targetEventId = options.eventId;
  const replacement =
    isEventId(sourceEventId) && isEventId(targetEventId) && targetEventId !== sourceEventId
      ? mEvent?.getRelation()
      : undefined;
  const originalEventId =
    replacement?.rel_type === RelationType.Replace && replacement.event_id === targetEventId
      ? targetEventId
      : sourceEventId;
  return callTranscript ? (
    <CallTranscriptCard
      transcript={callTranscript}
      sender={mEvent?.getSender()}
      roomId={options.roomId ?? mEvent?.getRoomId()}
      eventId={isEventId(sourceEventId) ? originalEventId : undefined}
      partialPreview={!resolved.isCompleteContent}
      fallback={textElement}
      highlightRegex={options.highlightRegex}
      linkifyOpts={options.linkifyOpts}
    />
  ) : (
    textElement
  );
}

export const renderAgentMessageContent = (
  options: RenderAgentMessageContentOptions
): ReactNode | undefined => {
  const { mEvent, fromMindroomAgent = false, content, msgType, passive } = options;
  const richActions = !passive && fromMindroomAgent;
  const getMessageStateSuffix = () => getMessageStateSuffixRenderer(options);

  const isTextMessage = matchesEnum(msgType, MsgType.Text);
  const isFileMessage = matchesEnum(msgType, MsgType.File);
  const canvasReceipt = !passive && isTextMessage ? readCanvasResponse(content) : undefined;
  if (canvasReceipt) {
    return (
      <CanvasResponseReceipt
        receipt={canvasReceipt}
        delivered={!options.pendingSend && !options.failedSend}
        renderStateSuffix={getMessageStateSuffix()}
      />
    );
  }

  const threadSummaryInfo = getThreadSummaryInfo(content);
  if (threadSummaryInfo) {
    return (
      <ThreadSummaryCard
        edited={options.edited}
        summaryInfo={threadSummaryInfo}
        renderBody={(props) => (
          <AgentReplyBody
            options={options}
            bodyContent={content}
            plainBody={props.body}
            customBody={props.customBody}
            allowRunError={false}
          />
        )}
      />
    );
  }

  const notice =
    richActions && !options.highlightRegex
      ? readAgentNoticeMarker(
          content,
          options.ts ?? mEvent?.getTs(),
          options.roomId ?? mEvent?.getRoomId(),
          options.displayName,
          mEvent?.getSender()
        )
      : null;
  if (notice) return notice;

  const roomId = options.roomId ?? mEvent?.getRoomId();

  if (richActions && roomId) {
    const common = {
      roomId,
      threadId: options.threadId ?? mEvent?.threadRootId ?? null,
      eventId: options.eventId ?? mEvent?.getId(),
      readOnly: options.readOnly,
    };
    const runCard = parseWorkflowRunCard(content);
    if (runCard) {
      return (
        <WorkflowRunCard
          card={runCard}
          sender={mEvent?.getSender()}
          updatedAt={
            options.contentRevisionTs ??
            workflowRunCardUpdatedAt(mEvent, mEvent?.replacingEvent() ?? undefined)
          }
          {...common}
        />
      );
    }
    const workflowQuestion = parseWorkflowRunQuestion(content);
    if (workflowQuestion) return <WorkflowQuestionCard question={workflowQuestion} {...common} />;
  }

  const secretRequest = richActions ? parseSecretRequestContent(content) : null;
  const secretRequestSender = mEvent?.getSender();
  if (secretRequest && roomId && secretRequestSender) {
    return (
      <SecretRequestCard
        request={secretRequest}
        roomId={roomId}
        agentUserId={secretRequestSender}
        eventId={options.eventId ?? mEvent?.getId()}
        readOnly={options.readOnly}
      />
    );
  }

  if (!passive && options.eventType === MINDROOM_TOOL_APPROVAL_EVENT) {
    const approval = fromMindroomAgent
      ? parseToolApprovalContent(options.eventType, content)
      : null;
    return approval ? (
      <ToolApprovalCard
        approval={approval}
        roomId={options.roomId}
        eventId={options.eventId}
        threadId={options.threadId}
        readOnly={options.readOnly}
      />
    ) : (
      <BrokenContent />
    );
  }

  let textKind: AgentTextKind | undefined;
  if (isTextMessage || isFileMessage) {
    if (isTextMessage && isTranscribingPlaceholder(content)) {
      return (
        <MText
          content={content}
          renderStateSuffix={getMessageStateSuffix()}
          renderBody={() => <TranscribingPlaceholder />}
        />
      );
    }
    textKind = 'text';
  } else if (matchesEnum(msgType, MsgType.Emote)) {
    textKind = 'emote';
  } else if (matchesEnum(msgType, MsgType.Notice)) {
    const uiAction = richActions ? content[CHAT_UI_ACTION_KEY] : undefined;
    const editableUiAction =
      !!uiAction &&
      typeof uiAction === 'object' &&
      (uiAction as Record<string, unknown>).action === 'show_canvas';
    if (mEvent && uiAction && (!options.edited || editableUiAction)) {
      const canvasTitle = readCanvasNoticeTitle(content);
      const uiActionButton = !options.readOnly && <ChatUiActionButton event={mEvent} />;
      const noticeElement = (
        <MNotice
          content={content}
          renderBody={
            canvasTitle
              ? () => (
                  <Box as="span" alignItems="Center" gap="200" data-canvas-notice-title>
                    <Icon size="100" src={Icons.Category} />
                    <span {...ownDirectionLine}>{canvasTitle}</span>
                  </Box>
                )
              : (props) => (
                  <AgentReplyBody
                    options={options}
                    bodyContent={content}
                    plainBody={props.body}
                    customBody={props.customBody}
                  />
                )
          }
          renderAfterBody={
            <>
              {uiActionButton}
              {renderRunErrorCard(options, content)}
            </>
          }
        />
      );
      return canvasTitle && !options.canvasAsNotice ? (
        <InlineCanvasFrame event={mEvent} readOnly={options.readOnly} fallback={noticeElement} />
      ) : (
        noticeElement
      );
    }
    textKind = 'notice';
  } else {
    return undefined;
  }

  const longTextSource = getRenderableLongTextSource(content, fromMindroomAgent, mEvent);
  if (!longTextSource && isFileMessage) {
    if (passive) return undefined;
    const pasteAttachment = getPasteAttachmentFile(content);
    return pasteAttachment ? (
      <PasteAttachmentContent owner={options.attachmentOwner} attachment={pasteAttachment} />
    ) : undefined;
  }

  const isStreaming = (fromMindroomAgent || !mEvent) && isAiRunStreaming(content);
  const { pluginFormattedBody } = options;
  const pluginContent =
    !getFormattedMessageBody(content) && pluginFormattedBody
      ? { ...content, format: 'org.matrix.custom.html', formatted_body: pluginFormattedBody }
      : content;
  const renderableContent = longTextSource
    ? longTextSource.previewContent
    : textKind !== 'emote' && isStreaming && isThinkingPlaceholderBody(content)
      ? content
      : withTextBodyHtmlFallback(pluginContent, fromMindroomAgent);

  return (
    <AgentTextMessage
      options={options}
      kind={textKind}
      isFileMessage={isFileMessage}
      renderableContent={renderableContent}
      longTextSource={longTextSource}
      isStreaming={isStreaming}
    />
  );
};
