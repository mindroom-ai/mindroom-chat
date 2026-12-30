import {
  EventType,
  M_POLL_END,
  M_POLL_RESPONSE,
  RelationType,
  type EventTimelineSet,
  type IPreviewUrlResponse,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import {
  getAiRunInfo,
  getStreamStatusFromContent,
  isFinishedAgentReply,
  readReplyPhase,
} from '../matrix/protocol/aiRun';
import { parseWorkflowRunCard } from '../matrix/protocol/workflowRunContent';
import { isLiveWorkflowRunStatus } from '../matrix/protocol/workflowFrame';
import { getAiRunCompactModelLabel } from '../matrix/protocol/aiRunModelLabel';
import { htmlBlockStarts } from '../matrix/protocol/toolPositions';
import {
  INTERACTIVE_INSTRUCTION_TEXT,
  readInteractiveQuestion,
  readQuestionAnswer,
  type InteractiveQuestion,
} from '../matrix/protocol/interactiveQuestion';
import {
  getCachedLongTextContent,
  getLongTextSource,
  type LongTextSource,
} from '../matrix/protocol/longText';
import { getThreadSummaryInfo, hasThreadSummary } from '../matrix/protocol/threadSummary';
import {
  isTrustedAgentSender,
  sanitizeContentForSender,
} from '../matrix/protocol/untrustedContent';
import {
  getEditedEvent,
  getEventReactions,
  getLatestMessageContent,
  trimReplyFromBody,
} from '../matrix/room';
import { isRecord } from '../lib/isRecord';
import { matchesEnum } from '../lib/matchesEnum';
import { countWrappedLines } from '../lib/textWrap';
import {
  isPollRelationEventType,
  isPollStartEventType,
  parsePollResponseContent,
  parsePollStartContent,
} from '../event-store/polls/pollProtocol';
import { selectPollEvents } from '../event-store/polls/pollTally';
import type { ParsedPollStart } from '../event-store/polls/pollTypes';
import {
  getTimelineMessageKind,
  MEDIA_MAX_SIZE,
  NOTICE_STATE_EVENT_TYPES,
} from '../event-store/timeline/timelineRowTypes';
import {
  formatMarkdownTextBodyAsHtml,
  MINDROOM_TOOL_REF_HTML_REG_G as TOOL_REF_HTML_G,
  MINDROOM_TOOL_REF_ICON as TOOL_ICON,
  MINDROOM_TOOL_REF_TEXT_REG as TOOL_REF_TEXT,
} from '../messages/html/blocks';
import { readCanvasResponse } from '../messages/canvas/canvasMessages';
import { getTextMessagePreviewUrls, hasMessageBodyUrlHint } from '../messages/content/bodyUrls';
import i18n from '../i18n/i18n';
import {
  MESSAGE_AVATAR_WIDTH_PX,
  MESSAGE_COLLAPSED_MAX_HEIGHT_EM,
  MESSAGE_LAYOUT_GAP_PX,
} from '../messages/layout/config';
import { peekUrlPreview } from '../messages/url-preview/urlPreviewCache';
import { estimateUrlPreviewRowPx } from '../messages/url-preview/urlPreviewHeight';
import type { MessageLinkCard } from '../plugins/messageLinks';
import { visibleTimelineReply, type TimelineReply } from './timelineReply';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { coarseDisclosureQuery, disclosure } from './TimelineDisclosure.css';

/* Pre-mount row height estimates from CSS/component invariants (Folds T400 22 px, MessageBase 8 px,
 * SenderLine 22/44 px, ModelBadge 94/114 px, ReadingLayout stacked header 64/68 px,
 * CodeBlock 16-line collapse, ScrollableTable, folds). */
const COLUMN_CHROME_PX = 80;
const COL = {
  wrap: 48,
  minWrap: 24,
  chromePx: COLUMN_CHROME_PX,
  // ReadingLayout's body spans the avatar column and its gap.
  readingChromePx: COLUMN_CHROME_PX - (MESSAGE_AVATAR_WIDTH_PX + MESSAGE_LAYOUT_GAP_PX),
  charPx: 8,
  gap: 0.4,
} as const;
const LINE_PX = 22;
const FOLDED_BODY_PX = MESSAGE_COLLAPSED_MAX_HEIGHT_EM * 16; // Default 16px font size.
const FOLDED_BODY_MAX_LINES = Math.ceil(FOLDED_BODY_PX / LINE_PX);
const MAX_LINES = 240;
const MEDIA_BODY_MAX_LINES = 9; // Media uses a separate caption estimate.
const BODY_SCAN_CHARS = 16_384;
const CODE = { wrap: 80, collapseLines: 16, collapsedPx: 270, linePx: 19.5 } as const;
const CODE_HEAD = { collapsed: { fine: 36, coarse: 53 }, open: { fine: 52, coarse: 71 } } as const;
const TABLE = { cellWrap: 44, rowPx: 17, narrowWrap: 55, wideCols: 3, ctrlPx: 66 } as const;
const QUESTION = { chromePx: 30, optionPx: 42, fallbackDeltaPx: 20 } as const;
const ROW = { compact: 6, base: 8, work: 28, toolRun: 38, reply: 24 } as const;
export const DAY_DIVIDER_ESTIMATE_PX = 34;
const EXTRA = { state: 28, badge: 31, file: 56, media: 240 } as const;
const PTR = {
  header: { fine: 38, coarse: 60 },
  // MessageBase's 16 px top margin, the 40/44 px header row, and the 8 px ReadingLayout row gap.
  readingHeader: { fine: 64, coarse: 68 },
  authorMin: { fine: 68, coarse: 90 },
  modelMin: { fine: 94, coarse: 114 },
  toolCog: { fine: 26, coarse: 36 },
} as const;

/** Characters per wrapped line for a timeline scroll container width; falls back to 48. */
export const columnWrapCharsForWidth = (
  columnWidth: number | undefined,
  options?: { readingLayout?: boolean }
): number => {
  if (!columnWidth || columnWidth <= 0) return COL.wrap;
  const chromePx = options?.readingLayout ? COL.readingChromePx : COL.chromePx;
  return Math.max(COL.minWrap, Math.floor((columnWidth - chromePx) / COL.charPx));
};

export const resolveTimelineLayoutMetrics = (
  scrollWidth: number | undefined,
  phone: boolean,
  options?: { readingLayout?: boolean; rootFontPx?: number }
) => {
  const coarse =
    typeof window === 'undefined' ? undefined : window.matchMedia?.(coarseDisclosureQuery)?.matches;
  const width = scrollWidth || (phone ? 390 : 960);
  const rootFontPx = options?.rootFontPx ?? 16;
  // Tiles span the scroll content, but the disclosure queries inside its two padded rails.
  const narrow = width - 2 * disclosure.railPaddingRem * rootFontPx <= disclosure.narrow;
  const controlMinPx = (coarse ?? phone) || narrow ? disclosure.touch : disclosure.fine;
  return {
    disclosureMinPx: Math.max(controlMinPx, disclosure.capsuleMinRem * rootFontPx),
    coarsePointer: phone || !!coarse,
    wrapChars: columnWrapCharsForWidth(width, options),
  };
};

const NO_PREVIEWS: readonly [] = [];

const CODE_BLOCK = /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi;
const PRE_OR_TOOL = new RegExp(`(<pre\\b[^>]*>[\\s\\S]*?<\\/pre>)|${TOOL_REF_HTML_G.source}`, 'gi');
const MX_REPLY = /<mx-reply\b[^>]*>[\s\S]*?<\/mx-reply>/gi;
const BLOCK_END = /<\/(p|li|h[1-6]|blockquote|div|dt|dd)>|<br\s*\/?>/gi;
const ANY_TAG = /<[^>]+>/g;
const BLANK_LINE_BREAK = /<br\s*\/?>\s*(?=<br\s*\/?>)/gi;
const PARAGRAPH_BREAK_RUN =
  /<\/p[\t\n\f\r ]*>(?:[\t\n\f\r ]*<br(?=[\t\n\f\r />])(?:[^<>"']|"[^"]*"|'[^']*')*>){2,}[\t\n\f\r ]*(?=<p[\t\n\f\r />])/gi;

const decodeEntities = (s: string) => s.replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);/gi, 'x');
const stripHtml = (s: string) => decodeEntities(s.replace(BLOCK_END, '\n').replace(ANY_TAG, ''));
const hasVisibleHtml = (s: string) =>
  s.replace(ANY_TAG, '').trim() !== '' || /<(?:img|video|audio)\b/i.test(s);
type ContentRecord = Record<string, unknown>;
const recordOf = (v: unknown) => (isRecord(v) ? v : undefined);
const keysOf = (obj: ContentRecord | undefined) => (obj ? Object.keys(obj).length : 0);
const sameItems = (a: readonly unknown[], b: readonly unknown[]) => a.every((v, i) => v === b[i]);

const plainBodyPx = (text: string, wrap: number, maxLines: number): number => {
  const lines =
    text.length > BODY_SCAN_CHARS ? maxLines : countWrappedLines(text, wrap, { maxLines });
  return lines * LINE_PX;
};

const countRuns = (n: number, splitAt: (i: number) => boolean): number => {
  let runs = 1;
  for (let i = 1; i < n; i += 1) if (splitAt(i)) runs += 1;
  return runs;
};

const estimateCodeBlockPx = (plainCode: string, wrap: number, coarse: boolean): number => {
  const ptr = coarse ? 'coarse' : 'fine';
  const trimmed = plainCode.replace(/\n$/, '');
  if (
    countWrappedLines(trimmed, CODE.wrap, { maxLines: CODE.collapseLines + 1 }) > CODE.collapseLines
  )
    return CODE_HEAD.collapsed[ptr] + CODE.collapsedPx;
  const rendered = countWrappedLines(trimmed, Math.max(COL.minWrap, wrap - 2));
  return CODE_HEAD.open[ptr] + rendered * CODE.linePx;
};

const estimateTablePx = (tableHtml: string, wrap: number): number => {
  let px = 0;
  let maxCols = 0;
  for (const row of tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    let cols = 0;
    let rowLines = 1;
    for (const cell of (row[1] ?? '').matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
      cols += 1;
      rowLines = Math.max(
        rowLines,
        countWrappedLines(stripHtml(cell[1] ?? ''), TABLE.cellWrap, { trim: true })
      );
    }
    maxCols = Math.max(maxCols, cols);
    px += TABLE.rowPx + rowLines * LINE_PX;
  }
  return px + (wrap < TABLE.narrowWrap && maxCols >= TABLE.wideCols ? TABLE.ctrlPx : 0);
};

const estimateBlankLines = (prose: string, collapseParagraphBreaks: boolean): number => {
  let blankLines = prose.match(BLANK_LINE_BREAK)?.length ?? 0;
  if (!collapseParagraphBreaks || blankLines === 0) return blankLines;
  let blockStarts: Set<number> | undefined;
  for (const { 0: run, index } of prose.matchAll(PARAGRAPH_BREAK_RUN)) {
    // Only scan for top-level blocks when there's a candidate. The normal block gap already
    // accounts for these separators; inline and nested breaks still need their blank lines.
    blockStarts ??= new Set(htmlBlockStarts(prose));
    if (blockStarts.has(index + run.length)) {
      blankLines -= run.match(BLANK_LINE_BREAK)?.length ?? 0;
    }
  }
  return blankLines;
};

const estimateRichHtmlPx = (
  html: string,
  { wrapChars: wrap, coarse, collapseParagraphBreaks }: Layout
): number => {
  let extraPx = 0;
  let extraBlocks = 0;
  const prose = html
    .replace(CODE_BLOCK, (_m, code: string) => {
      extraPx += estimateCodeBlockPx(decodeEntities(code.replace(ANY_TAG, '')), wrap, coarse);
      extraBlocks += 1;
      return '\n';
    })
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, tableHtml: string) => {
      extraPx += estimateTablePx(tableHtml, wrap);
      extraBlocks += 1;
      return '\n';
    });
  const text = stripHtml(prose);
  if (extraPx === 0 && !text.trim()) return 0;
  const blankBrs = estimateBlankLines(prose, collapseParagraphBreaks);
  const blocks = (prose.match(/<(p|ul|ol|table|blockquote|h[1-6])\b/gi)?.length ?? 0) + extraBlocks;
  return Math.round(
    extraPx +
      (countWrappedLines(text, wrap, { trim: true }) +
        blankBrs +
        Math.max(0, blocks - 1) * COL.gap) *
        LINE_PX
  );
};

const customHtml = (c: unknown): string | undefined => {
  if (!isRecord(c) || c.format !== 'org.matrix.custom.html') return undefined;
  const fb = typeof c.formatted_body === 'string' ? c.formatted_body : undefined;
  const stripped =
    fb && /<mx-reply\b/i.test(fb) && /<\/mx-reply>/i.test(fb) ? fb.replace(MX_REPLY, '') : fb;
  return stripped && stripped.trim() ? stripped : undefined;
};

const hasLongTextTag = (c: ContentRecord) =>
  c['io.mindroom.long_text'] !== undefined ||
  recordOf(c['m.new_content'])?.['io.mindroom.long_text'] !== undefined;

const estimateMediaPx = (content: ContentRecord, type: string): number | undefined => {
  const msgtype = type === 'm.sticker' ? 'm.image' : content.msgtype;
  if (msgtype === 'm.file' && hasLongTextTag(content)) return undefined;
  if (msgtype === 'm.file' || msgtype === 'm.audio') return EXTRA.file;
  if (msgtype !== 'm.image' && msgtype !== 'm.video') return undefined;
  const { w, h } = recordOf(content.info) ?? {};
  return typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0
    ? Math.round(h * Math.min(1, MEDIA_MAX_SIZE.width / w, MEDIA_MAX_SIZE.height / h))
    : EXTRA.media;
};

const hasReasoning = (c: ContentRecord) =>
  [c['io.mindroom.live_reasoning'], recordOf(c['io.mindroom.reasoning'])?.text].some(
    (v) => typeof v === 'string' && v.trim() !== ''
  );

type Layout = {
  compact: boolean;
  collapseParagraphBreaks: boolean;
  wrapChars: number;
  coarse: boolean;
  showToolCalls: boolean;
  bodyExpanded: boolean;
  foldedBodyPx: number;
  hasInlinePastes: boolean;
};

const estimateToolWorkPx = (
  html: string | undefined,
  body: string,
  layout: Layout,
  foldsFinished: boolean,
  reasoning: boolean
): number | undefined => {
  const { wrapChars: wrap, coarse, showToolCalls } = layout;
  const controls = (runs: number) => {
    if (showToolCalls) return (reasoning ? ROW.work : 0) + runs * ROW.toolRun;
    return reasoning ? ROW.work : PTR.toolCog[coarse ? 'coarse' : 'fine'];
  };
  if (html?.includes(TOOL_ICON)) {
    const matches = [...html.matchAll(PRE_OR_TOOL)].filter((m) => !m[1]);
    if (matches.length === 0) return undefined;
    const stripTools = (s: string) => s.replace(PRE_OR_TOOL, (_m, pre?: string) => pre ?? '');
    const fragPx = (s: string) => estimateRichHtmlPx(s, layout);
    const last = matches.at(-1)!;
    const start = last.index ?? 0;
    const end = start + last[0].length;
    const noCut = /^[\s]*(?:<br\s*\/?>[\s]*)*<\/(?:li|blockquote|h[1-6]|td|th)>/i;
    if (foldsFinished && !noCut.test(html.slice(end))) {
      const tail = html.slice(end).replace(/^(?:[\s]+|<br\s*\/?>|<\/p>)+/i, '');
      if (hasVisibleHtml(stripTools(html.slice(0, start))) && hasVisibleHtml(tail)) {
        return ROW.work + fragPx(tail);
      }
    }
    const runs = countRuns(matches.length, (i) => {
      const prevEnd = (matches[i - 1]!.index ?? 0) + matches[i - 1]![0].length;
      return hasVisibleHtml(html.slice(prevEnd, matches[i]!.index ?? prevEnd));
    });
    const cleaned = stripTools(html).replace(/<p\b[^>]*>[\s]*(?:<br\s*\/?>[\s]*)*<\/p>/gi, '');
    return controls(runs) + fragPx(cleaned);
  }
  if (!body.includes(TOOL_ICON)) return undefined;
  const plainPx = (text: string) => plainBodyPx(trimReplyFromBody(text), wrap, MAX_LINES);
  const lines = body.split('\n');
  const idxs = lines.flatMap((l, i) => (TOOL_REF_TEXT.test(l) ? [i] : []));
  if (idxs.length === 0) return undefined;
  const lastIdx = idxs.at(-1)!;
  if (foldsFinished) {
    const head = lines.slice(0, lastIdx).some((l) => l.trim() !== '' && !TOOL_REF_TEXT.test(l));
    const rest = lines.slice(lastIdx + 1);
    const tail = rest.join('\n').trim();
    if (head && tail) return ROW.work + plainPx(tail);
  }
  const runs = countRuns(idxs.length, (i) =>
    lines.slice(idxs[i - 1]! + 1, idxs[i]).some((l) => l.trim() !== '')
  );
  const cleaned = lines
    .filter((l) => !TOOL_REF_TEXT.test(l))
    .join('\n')
    .trim();
  return controls(runs) + (cleaned ? plainPx(cleaned) : 0);
};

type AttachmentMember = {
  event: MatrixEvent;
  timelineSet?: MessageRowEstimateOptions['timelineSet'];
};

export type MessageRowEstimateOptions = {
  compact: boolean;
  /** Open threads share the compact room gaps and collapse explicit paragraph separators. */
  compactRhythm?: boolean;
  chronologicalRoom?: boolean;
  /** Set by the timeline context when a row shares its predecessor’s author line. */
  collapse?: boolean;
  readingLayout?: boolean;
  wrapChars?: number;
  coarsePointer?: boolean;
  showToolCalls?: boolean;
  manualExpanded?: boolean;
  foldedBodyPx?: number;
  hasInlinePastes?: boolean;
  attachmentCaption?: AttachmentMember & { file?: AttachmentMember };
  timelineSet?: Pick<EventTimelineSet, 'relations'> & Partial<Pick<EventTimelineSet, 'room'>>;
  longTextCacheOwner?: object;
  urlPreviewCacheOwner?: object;
  matchMessageLink?: (url: string) => MessageLinkCard | undefined;
};

type PollEstimateState = { pollEnded: boolean; pollHasVotes: boolean };
const OPEN_POLL: PollEstimateState = { pollEnded: false, pollHasVotes: false };

const readPollState = (
  timelineSet: MessageRowEstimateOptions['timelineSet'],
  rootEvent: MatrixEvent,
  { answers }: ParsedPollStart
): PollEstimateState => {
  const pollId = rootEvent.getId?.();
  const rels = timelineSet?.relations;
  if (!pollId || !rels) return OPEN_POLL;
  const references = (name: string, altName: string) =>
    [name, altName].flatMap(
      (type) =>
        rels.getChildEventsForEvent(pollId, RelationType.Reference, type)?.getRelations() ?? []
    );
  const { end, latestResponses } = selectPollEvents(
    rootEvent,
    timelineSet?.room,
    references(M_POLL_END.name, M_POLL_END.altName),
    references(M_POLL_RESPONSE.name, M_POLL_RESPONSE.altName)
  );
  if (!latestResponses.size && !end) return OPEN_POLL;
  const answerIds = new Set(answers.map(({ id }) => id));
  for (const event of latestResponses.values()) {
    const vote = parsePollResponseContent(event.getOriginalContent());
    if (!!vote?.length && vote.every((id) => answerIds.has(id)))
      return { pollEnded: !!end, pollHasVotes: true };
  }
  return { pollEnded: !!end, pollHasVotes: false };
};

const pollSmallTextPx = (text: string, width: number) =>
  countWrappedLines(text, Math.floor(width / 7)) * 18;

const estimatePollPx = (
  poll: ParsedPollStart | undefined,
  wrap: number,
  { pollEnded, pollHasVotes }: PollEstimateState
): number => {
  // PollCard.css.ts Card: 34rem cap, 8px margins, 12px padding and 1px borders.
  const innerWidth = Math.max(120, Math.min(544, wrap * COL.charPx) - 26);
  const cardPx = 42;
  // Warning: 10px margins and 9px padding, with 13px text like Status.
  if (!poll)
    return cardPx + 38 + pollSmallTextPx(i18n.t('featureUi.polls.unavailable'), innerWidth - 18);

  // Head: 17px/1.4 question, 7px gap, 12px badge text with 3px padding, 12px end margin.
  const questionLines = countWrappedLines(poll.question, Math.floor(innerWidth / 9));
  const headPx = questionLines * 24 + 7 + 22 + 12;
  // Options: 7px gaps, a 42px minimum, and 8px block/10px inline padding plus borders.
  const showTally = pollEnded || poll.kind === 'disclosed';
  const optionWrap = Math.floor(Math.max(80, innerWidth - 22 - (showTally ? 80 : 0)) / COL.charPx);
  let optionsPx = (poll.answers.length - 1) * 7;
  for (const { text } of poll.answers) {
    optionsPx += Math.max(42, 18 + countWrappedLines(text, optionWrap) * LINE_PX);
  }
  // The 9px Status bottom margin collapses with Actions' 12px start margin.
  const statusPx = showTally
    ? 0
    : 9 + pollSmallTextPx(i18n.t('featureUi.polls.hiddenResults'), innerWidth);
  // Estimate 36px between the default KitButton's 32px fine minimum and 44px touch target.
  const actionsPx = 12 + (!pollEnded || pollHasVotes ? 36 : 0);
  return cardPx + headPx + optionsPx + statusPx + actionsPx;
};

type MarkdownBodyPrice = {
  readonly key: readonly unknown[];
  readonly wrapChars: number;
  readonly innerPx: number;
  readonly spareWrapChars?: number;
  readonly spareInnerPx?: number;
};

type RowPrice = Pick<RowEstimate, 'px' | 'markdownBody'>;

type RowPricingFacts = {
  event: MatrixEvent;
  content: ContentRecord;
  layout: Layout;
  previewsInsideFold: boolean;
  previewPx: number;
  isAgent: boolean;
  isSummaryMarker: boolean;
  isCanvasReceipt: boolean;
  hasSummary: boolean;
  question?: { total: number; shown: number };
  poll?: ParsedPollStart;
  pollState: PollEstimateState;
  previousMarkdown?: MarkdownBodyPrice;
};

const priceMessageRow = ({
  event,
  content,
  layout,
  previewsInsideFold,
  previewPx,
  isAgent,
  isSummaryMarker,
  isCanvasReceipt,
  hasSummary,
  question,
  poll,
  pollState,
  previousMarkdown,
}: RowPricingFacts): RowPrice => {
  const type = event.getType();
  const relation = event.getRelation()?.rel_type;
  if (
    relation === RelationType.Replace ||
    relation === RelationType.Annotation ||
    isPollRelationEventType(type)
  )
    return { px: 0 };
  const { compact, wrapChars: wrap, bodyExpanded, foldedBodyPx, hasInlinePastes } = layout;
  const base = compact ? ROW.compact : ROW.base;
  if (isPollStartEventType(type)) {
    if (event.isRedacted?.() || event.isDecryptionFailure?.()) return { px: base + LINE_PX };
    return { px: base + estimatePollPx(poll, wrap, pollState) };
  }
  if (isSummaryMarker || matchesEnum(type, EventType.RoomMessageEncrypted) || isCanvasReceipt)
    return { px: base + LINE_PX };
  const alwaysExpanded = isAgent || hasSummary;
  const rawBody = typeof content.body === 'string' ? content.body : '';
  const body = trimReplyFromBody(rawBody);
  const mediaPx = estimateMediaPx(content, type);
  if (mediaPx !== undefined) {
    const captionLines = alwaysExpanded ? MAX_LINES : MEDIA_BODY_MAX_LINES;
    return { px: base + Math.max(plainBodyPx(body, wrap, captionLines), mediaPx) };
  }
  const workflow = isAgent ? parseWorkflowRunCard(content) : null;
  if (workflow) return { px: isLiveWorkflowRunStatus(workflow.status) ? 140 : 52 };
  const inFull = alwaysExpanded || bodyExpanded || hasInlinePastes;
  const maxLines = inFull ? MAX_LINES : FOLDED_BODY_MAX_LINES;
  const suppliedHtml = customHtml(content);
  const reasoning = isAgent && hasReasoning(content);
  const foldsFinished = isAgent && isFinishedAgentReply(content);
  // Key by the resolved raw body, never by a trimmed slice or rendered HTML.
  const markdownKey =
    !suppliedHtml && alwaysExpanded && body
      ? [
          rawBody,
          isAgent,
          reasoning,
          foldsFinished,
          layout.coarse,
          layout.showToolCalls,
          layout.collapseParagraphBreaks,
          question?.total,
          question?.shown,
        ]
      : undefined;
  let markdownBody =
    markdownKey && previousMarkdown && sameItems(previousMarkdown.key, markdownKey)
      ? previousMarkdown
      : undefined;
  let innerPx =
    markdownBody?.wrapChars === wrap
      ? markdownBody.innerPx
      : markdownBody?.spareWrapChars === wrap
        ? markdownBody.spareInnerPx
        : undefined;
  if (innerPx === undefined) {
    const html =
      suppliedHtml ?? (markdownKey ? formatMarkdownTextBodyAsHtml(body) || undefined : undefined);
    innerPx =
      (isAgent ? estimateToolWorkPx(html, body, layout, foldsFinished, reasoning) : undefined) ??
      (reasoning ? ROW.work : 0) +
        ((html && estimateRichHtmlPx(html, layout)) || plainBodyPx(body, wrap, maxLines));

    if (question) {
      const hasFb =
        body.includes(INTERACTIVE_INSTRUCTION_TEXT) ||
        !!html?.includes(INTERACTIVE_INSTRUCTION_TEXT);
      const minCard = QUESTION.chromePx + question.shown * QUESTION.optionPx;
      innerPx = hasFb
        ? Math.max(
            minCard,
            innerPx +
              question.shown * QUESTION.fallbackDeltaPx -
              (question.total - question.shown) * LINE_PX
          )
        : innerPx + minCard;
    }
    markdownBody =
      markdownKey && html
        ? {
            key: markdownKey,
            wrapChars: wrap,
            innerPx,
            spareWrapChars: markdownBody?.wrapChars,
            spareInnerPx: markdownBody?.innerPx,
          }
        : undefined;
  }
  const cap = inFull ? MAX_LINES * LINE_PX : foldedBodyPx;
  // Sidecars and grouped captions can put their previews inside the body fold.
  if (previewsInsideFold) innerPx += previewPx;
  // Saturating the bounded line scan reaches the fold even when zoom makes it taller.
  if (!inFull && innerPx >= FOLDED_BODY_PX) innerPx = cap;
  return { px: base + Math.min(innerPx, cap) + (previewsInsideFold ? 0 : previewPx), markdownBody };
};

type RowEstimate = PollEstimateState & {
  trustedAgent: boolean;
  key: readonly unknown[];
  resolvedEdit?: MatrixEvent;
  editSnap?: readonly [unknown, number, unknown, number];
  longTextSource?: LongTextSource;
  hydratedContent?: object;
  previewUrls: readonly string[];
  previewRaws: readonly (IPreviewUrlResponse | undefined)[];
  question?: InteractiveQuestion;
  questionAnswered?: boolean;
  isPoll: boolean;
  pollLanguage?: string;
  poll?: ParsedPollStart;
  px: number;
  markdownBody?: MarkdownBodyPrice;
  ownRun: boolean;
  hasModelBadge: boolean;
  isSummaryMarker: boolean;
};

/** Avoids edit resolution and HTML/Markdown parsing on unchanged cache hits. */
const rowEstimates = new WeakMap<MatrixEvent, RowEstimate>();

const snapshotEdit = (edit: MatrixEvent): readonly [unknown, number, unknown, number] => {
  const content = recordOf(edit.getContent());
  const nc = recordOf(content?.['m.new_content']);
  return [content, keysOf(content), nc, keysOf(nc)];
};

const resolveRowEstimate = (event: MatrixEvent, opts: MessageRowEstimateOptions): RowEstimate => {
  const {
    compact,
    compactRhythm: collapseParagraphBreaks = false,
    wrapChars = COL.wrap,
    foldedBodyPx = FOLDED_BODY_PX,
    hasInlinePastes = false,
    timelineSet,
    longTextCacheOwner,
    urlPreviewCacheOwner,
    matchMessageLink,
  } = opts;
  const coarse = opts.coarsePointer ?? false;
  const showToolCalls = opts.showToolCalls ?? false;
  const bodyExpanded = opts.manualExpanded ?? false;
  const previewsInCaptionFold = !hasInlinePastes && opts.attachmentCaption?.event === event;
  const raw = recordOf(event.getContent()) ?? {};
  const repl = event.replacingEvent?.() ?? undefined;
  const replContent = recordOf(repl?.getContent());
  const id = event.getId?.();
  const syncedEdit = id ? getSyncedEdit(id) : undefined;
  const rels = id ? timelineSet?.relations : undefined;
  const msgRel = rels?.getChildEventsForEvent(id!, RelationType.Replace, EventType.RoomMessage);
  const type = event.getType();
  const typeRel = !matchesEnum(type, EventType.RoomMessage)
    ? rels?.getChildEventsForEvent(id!, RelationType.Replace, type)
    : undefined;
  const msgRelCount = msgRel?.getRelations().length ?? 0;
  const typeRelCount = typeRel?.getRelations().length ?? 0;
  const bundledEdit = recordOf(event.getUnsigned?.()?.['m.relations'])?.[RelationType.Replace];
  const redacted = !!event.isRedacted?.();
  const decryptionFailed = !!event.isDecryptionFailure?.();
  const messageKey = [type, redacted, decryptionFailed, raw, keysOf(raw)];
  const editKey = [
    repl,
    replContent,
    keysOf(replContent),
    syncedEdit,
    syncedEdit?.getContent(),
    msgRel,
    msgRelCount,
    typeRel,
    typeRelCount,
    bundledEdit,
  ];
  const layoutKey = [
    compact,
    collapseParagraphBreaks,
    wrapChars,
    coarse,
    showToolCalls,
    bodyExpanded,
    foldedBodyPx,
    hasInlinePastes,
    previewsInCaptionFold,
  ];
  const key = [...messageKey, ...editKey, ...layoutKey, urlPreviewCacheOwner, matchMessageLink];
  const sender = event.getSender() ?? undefined;
  const cachedSidecar = (src: LongTextSource | undefined) =>
    src && longTextCacheOwner ? getCachedLongTextContent(src, longTextCacheOwner) : undefined;
  const cachedPreviews = (urls: readonly string[]) =>
    urlPreviewCacheOwner && urls.length
      ? urls.map((url) => peekUrlPreview(urlPreviewCacheOwner, url, event.getTs()))
      : NO_PREVIEWS;
  const isAnswered = (iq: InteractiveQuestion) => {
    const list = id && timelineSet ? getEventReactions(timelineSet, id)?.getRelations() : undefined;
    return !!list?.length && !!readQuestionAnswer(list, iq, sender);
  };

  const room = timelineSet?.room;
  const isAgent = room
    ? isTrustedMindroomAgent(sender, room.myUserId, room)
    : isTrustedAgentSender(sender, event.getRoomId?.());
  const known = rowEstimates.get(event);
  let pollState: PollEstimateState | undefined;
  if (
    known &&
    (!known.isPoll || known.pollLanguage === i18n.language) &&
    known.trustedAgent === isAgent &&
    sameItems(known.key, key) &&
    (!known.resolvedEdit ||
      (!known.resolvedEdit.isRedacted?.() &&
        sameItems(known.editSnap!, snapshotEdit(known.resolvedEdit)))) &&
    (!known.longTextSource || cachedSidecar(known.longTextSource) === known.hydratedContent) &&
    (known.previewUrls.length === 0 ||
      sameItems(known.previewRaws, cachedPreviews(known.previewUrls))) &&
    (!known.question || isAnswered(known.question) === known.questionAnswered)
  ) {
    if (!known.isPoll || !known.poll) return known;
    pollState = readPollState(timelineSet, event, known.poll);
    if (pollState.pollEnded === known.pollEnded && pollState.pollHasVotes === known.pollHasVotes)
      return known;
  }

  const hasEdit =
    !!repl || msgRelCount > 0 || typeRelCount > 0 || !!syncedEdit || bundledEdit !== undefined;
  const resolvedEdit = hasEdit ? getEditedEvent(id ?? '', event, timelineSet) : undefined;
  const isPoll = isPollStartEventType(type);
  // An unreadable applied edit can mask the original content in the SDK's getContent().
  const base: ContentRecord =
    resolvedEdit || repl ? getLatestMessageContent(event, resolvedEdit) : raw;
  const longTextSource = hasLongTextTag(base) ? getLongTextSource(base) : undefined;
  const hydratedContent = cachedSidecar(longTextSource);
  const content: ContentRecord = hydratedContent
    ? {
        ...base,
        format: undefined,
        formatted_body: undefined,
        ...sanitizeContentForSender(hydratedContent, sender, isAgent),
      }
    : base;

  const q = isAgent ? readInteractiveQuestion(content, event.getOriginalContent?.()) : undefined;
  const answered = !!q && isAnswered(q);
  const qCounts = q && { total: q.options.length, shown: answered ? 1 : q.options.length };
  const isSummaryMarker = !!getThreadSummaryInfo(content)?.summaryText;
  const isCanvasReceipt =
    matchesEnum(type, EventType.RoomMessage) && !longTextSource && !!readCanvasResponse(base);
  const hasSummary = hasThreadSummary(content);
  const poll =
    isPoll && !redacted && !decryptionFailed ? parsePollStartContent(content) : undefined;
  pollState ??= poll ? readPollState(timelineSet, event, poll) : OPEN_POLL;
  const previewUrls =
    urlPreviewCacheOwner &&
    !isPoll &&
    !isCanvasReceipt &&
    type !== 'm.sticker' &&
    hasMessageBodyUrlHint(content) &&
    !hasSummary &&
    !(isAgent && readReplyPhase(content) === 'live')
      ? getTextMessagePreviewUrls(content).filter((url) => !matchMessageLink?.(url))
      : NO_PREVIEWS;
  const previewRaws = cachedPreviews(previewUrls);
  const previewPx = estimateUrlPreviewRowPx(previewUrls, previewRaws, wrapChars * COL.charPx);
  const layout: Layout = {
    compact,
    collapseParagraphBreaks,
    wrapChars,
    coarse,
    showToolCalls,
    bodyExpanded,
    foldedBodyPx,
    hasInlinePastes,
  };
  const price = priceMessageRow({
    event,
    content,
    layout,
    previewsInsideFold: previewsInCaptionFold || !!longTextSource,
    previewPx,
    isAgent,
    isSummaryMarker,
    isCanvasReceipt,
    hasSummary,
    question: qCounts,
    poll,
    pollState,
    previousMarkdown: known?.markdownBody,
  });
  const aiRun = getAiRunInfo(content);
  const entry: RowEstimate = {
    trustedAgent: isAgent,
    key,
    resolvedEdit,
    editSnap: resolvedEdit ? snapshotEdit(resolvedEdit) : undefined,
    longTextSource,
    hydratedContent,
    previewUrls,
    previewRaws,
    question: q,
    questionAnswered: q ? answered : undefined,
    isPoll,
    pollLanguage: isPoll ? i18n.language : undefined,
    poll,
    ...pollState,
    ...price,
    ownRun: !!aiRun || (isAgent && !!getStreamStatusFromContent(content)),
    hasModelBadge: !!aiRun && !!getAiRunCompactModelLabel(aiRun),
    isSummaryMarker,
  };
  rowEstimates.set(event, entry);
  return entry;
};

/** Intrinsic message height, including its quote and author chrome but not timeline dividers. */
export const estimateThreadRowHeight = (
  event: MatrixEvent,
  reply: TimelineReply | null | undefined,
  opts: MessageRowEstimateOptions
): number => {
  const entry = resolveRowEstimate(event, opts);
  if (entry.px === 0) return 0;
  let bodyPx = entry.px;
  const caption = opts.attachmentCaption;
  if (caption) {
    const memberPx = ({ event, timelineSet }: AttachmentMember) =>
      resolveRowEstimate(event, { ...opts, timelineSet }).px;
    // Only the anchor owns the row chrome. The caption price already includes the row base.
    const { file } = caption;
    const base = opts.compact ? ROW.compact : ROW.base;
    const filePx = file ? (file.event === event ? entry.px : memberPx(file)) - base : 0;
    bodyPx = memberPx(caption) + filePx;
  }
  if (visibleTimelineReply(reply, entry.trustedAgent)) bodyPx += ROW.reply;
  if (opts.compact || entry.isSummaryMarker) return bodyPx;
  // Compact rhythm trims 2 px on each side of the body and halves the default
  // 16 px author-group gap. The same sender's rows already had no gap to halve.
  const compactRhythm = opts.compactRhythm || opts.chronologicalRoom;
  const paddingSaved = compactRhythm ? 4 : 0;
  const rowPx = bodyPx - paddingSaved;
  if (opts.collapse && !entry.ownRun) return rowPx;
  const ptr = opts.coarsePointer ? 'coarse' : 'fine';
  const gapSaved = compactRhythm ? 8 : 0;
  // The full-width body sits below the header; the inline model badge doesn't add height.
  if (opts.readingLayout) return rowPx + PTR.readingHeader[ptr] - gapSaved;
  // Thread measurements include the same outer padding savings at the avatar/model floor.
  const minPx =
    (entry.hasModelBadge ? PTR.modelMin : PTR.authorMin)[ptr] -
    (opts.compactRhythm ? paddingSaved : 0);
  return Math.max(minPx, rowPx + PTR.header[ptr]) - gapSaved;
};

/** Intrinsic room row height, including state notices and the thread badge. */
export const estimateRoomRowHeight = (
  event: MatrixEvent,
  reply: TimelineReply | null | undefined,
  opts: Omit<MessageRowEstimateOptions, 'compact'> & {
    threadBadge?: boolean;
    historicalActivityBody?: string;
  } = {}
): number => {
  const type = event.getType();
  if (event.getStateKey() !== undefined)
    return NOTICE_STATE_EVENT_TYPES.has(type) ? EXTRA.state : 0;
  if (!getTimelineMessageKind(event)) return 0;
  const rowPx = opts.historicalActivityBody
    ? (opts.chronologicalRoom ? 4 : ROW.base) +
      20 * countWrappedLines(opts.historicalActivityBody, opts.wrapChars ?? COL.wrap)
    : estimateThreadRowHeight(event, reply, { ...opts, compact: false });
  return rowPx === 0 ? 0 : rowPx + (opts.threadBadge ? EXTRA.badge : 0);
};
