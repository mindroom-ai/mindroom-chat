import { sanitizeCustomHtml } from '../rich-text/sanitize';
import {
  MINDROOM_TOOL_REF_HTML_REG_G,
  MINDROOM_TOOL_REF_ICON,
  formatMessageTextBodyAsHtml,
  parseToolRefText,
  type ToolRefParseResult,
} from './html/blocks';
import { countToolRefIcons, getRenderedToolRefs } from './agent-run/toolRefDom';
import {
  getContentToolTraceEvents,
  isToolTraceV2,
  type ToolTraceEvent,
} from '../matrix/protocol/toolTrace';

const COPY_TEXT_MSGTYPES = new Set(['m.text', 'm.notice', 'm.emote']);
const TOOL_TRACE_KEY = 'io.mindroom.tool_trace';
const LONG_TEXT_KEY = 'io.mindroom.long_text';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const asTraceText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim() || undefined : undefined;

export const isCopyTextMessageContent = (content: Record<string, unknown>): boolean =>
  typeof content.msgtype === 'string' && COPY_TEXT_MSGTYPES.has(content.msgtype);

export type MessageCopyTextSource = {
  body: string;
  /** The HTML rendered alongside `body`, when the sender provided one. */
  formattedBody?: string;
  /**
   * Whether to derive tool blocks for a body without HTML from the plain-body
   * fallback. Only plain events use it. Hydrated long text renders as plain
   * text, and long-text previews use a Markdown fallback that copy does not mirror,
   * so their markers stay in the copy.
   */
  plainBodyFallback: boolean;
  toolTraceEvents?: ToolTraceEvent[];
};

const getNewContent = (
  content: Record<string, unknown> | undefined
): Record<string, unknown> | undefined =>
  isRecord(content?.['m.new_content']) ? content?.['m.new_content'] : undefined;

export const getMessageCopyTextSource = (
  content: Record<string, unknown>,
  originalContent: Record<string, unknown>,
  resolvedLongTextContent?: Record<string, unknown>
): MessageCopyTextSource | undefined => {
  // Ordered by preference: hydrated long text first, then the latest edit,
  // then the original event. Like the renderer, hydrated long text keeps its
  // own trace instead of borrowing the envelope's.
  const families = [
    [resolvedLongTextContent, getNewContent(resolvedLongTextContent)].filter(isRecord),
    [content, getNewContent(content), originalContent].filter(isRecord),
  ];
  const family = families.find((candidates) =>
    candidates.some((candidate) => asNonEmptyString(candidate.body))
  );
  const bodySource = family?.find((candidate) => asNonEmptyString(candidate.body));
  if (!family || !bodySource) return undefined;

  const traceSource = [bodySource, ...family].find(
    (candidate) => candidate[TOOL_TRACE_KEY] !== undefined
  );

  return {
    body: bodySource.body as string,
    formattedBody:
      typeof bodySource.formatted_body === 'string' ? bodySource.formatted_body : undefined,
    plainBodyFallback:
      family === families[1] && !family.some((candidate) => candidate[LONG_TEXT_KEY] !== undefined),
    toolTraceEvents:
      traceSource && isToolTraceV2(traceSource)
        ? getContentToolTraceEvents(traceSource)
        : undefined,
  };
};

const splitLines = (text: string): string[] => text.replace(/\r\n?/g, '\n').split('\n');

export type ToolMarkerScan = {
  lines: string[];
  toolRefs: Array<ToolRefParseResult | undefined>;
};

const matchToolMarkerLines = (
  body: string,
  toolBlocks: ToolRefParseResult[]
): ToolMarkerScan | undefined => {
  const lines = splitLines(body);
  const toolRefs = lines.map((line) => parseToolRefText(line));
  const markers = toolRefs.filter((toolRef): toolRef is ToolRefParseResult => !!toolRef);
  const displayed = new Map(toolBlocks.map((toolBlock) => [toolBlock.index, toolBlock]));
  if (
    displayed.size !== toolBlocks.length ||
    markers.length !== toolBlocks.length ||
    new Set(markers.map(({ index }) => index)).size !== markers.length ||
    // The pending ⏳ must be part of the block too, not left behind as text.
    markers.some(
      ({ index, toolName, pending }) =>
        displayed.get(index)?.toolName !== toolName || displayed.get(index)?.pending !== pending
    )
  ) {
    return undefined;
  }
  return { lines, toolRefs };
};

/**
 * Find the body's tool-marker lines, but only when they provably are exactly
 * the tool blocks the renderer displays. Every 🔧 in the rendered text must sit
 * in a tool block, every 🔧 in the body on a marker line, and the two must match
 * one to one. Then no marker line can also render as visible text, whatever
 * code, math, quotes, or spelling surround it. Anything else copies the body
 * unchanged.
 *
 * `toolRows` is whether the renderer draws tool rows for this message at all (`toolRows` in
 * `renderAgentMessageContent`): an agent's of the viewer's homeserver, or content the app made.
 * Anyone else's marker lines show as the text they are, and are copied.
 *
 * Takes plain strings so callers can memoize this, the expensive step.
 */
export const scanToolMarkerLines = (
  body: string,
  formattedBody: string | undefined,
  plainBodyFallback: boolean,
  toolRows: boolean
): ToolMarkerScan | undefined => {
  if (!toolRows || !body.includes(MINDROOM_TOOL_REF_ICON)) return undefined;

  // Mirror the renderer, which sanitizes formatted_body or its plain-body fallback.
  const rawHtml =
    formattedBody ?? (plainBodyFallback ? formatMessageTextBodyAsHtml(body) : undefined);
  if (!rawHtml) return undefined;
  const html = sanitizeCustomHtml(rawHtml);

  const { toolBlocks, iconCount, toolBlockIconCount } = getRenderedToolRefs(html);
  if (toolBlocks.length === 0 || iconCount !== toolBlockIconCount) return undefined;
  const scan = matchToolMarkerLines(body, toolBlocks);
  if (!scan) return undefined;
  const markerIconCount = scan.lines.reduce(
    (count, line, index) => (scan.toolRefs[index] ? count + countToolRefIcons(line) : count),
    0
  );
  return countToolRefIcons(body) === markerIconCount ? scan : undefined;
};

/** Unlike copy, forwarding stops when a possible tool marker cannot be matched safely. */
export const scanForwardToolMarkerLines = (
  body: string,
  formattedBody: string | undefined
): ToolMarkerScan | 'ambiguous' | undefined => {
  if (!formattedBody && !body.includes(MINDROOM_TOOL_REF_ICON)) return undefined;
  const rawHtml = formattedBody ?? formatMessageTextBodyAsHtml(body);
  const html = rawHtml ? sanitizeCustomHtml(rawHtml) : '';
  const { toolBlocks, iconCount, toolBlockIconCount } = getRenderedToolRefs(html);
  if (toolBlocks.length > 0) {
    if (iconCount !== toolBlockIconCount) return 'ambiguous';
    const scan = matchToolMarkerLines(body, toolBlocks);
    if (!scan) return 'ambiguous';
    const markerIconCount = scan.lines.reduce(
      (count, line, index) => (scan.toolRefs[index] ? count + countToolRefIcons(line) : count),
      0
    );
    if (countToolRefIcons(body) !== markerIconCount) return 'ambiguous';
    return scan;
  }

  // A marker in either representation that the scanner could not match is not safe to forward.
  if (
    html.search(MINDROOM_TOOL_REF_HTML_REG_G) !== -1 ||
    splitLines(body).some((line) => parseToolRefText(line))
  ) {
    return 'ambiguous';
  }
  return undefined;
};

type ToolMarkerLineVisitor = (toolRef: ToolRefParseResult) => string[];

/**
 * Replace marker lines with `visit`'s lines. Blank lines around a marker
 * collapse so it never leaves a gap wider than one blank line, and a marker
 * between two text lines still separates them.
 */
const replaceToolMarkerLines = (
  { lines, toolRefs }: ToolMarkerScan,
  visit: ToolMarkerLineVisitor
): string => {
  const output: string[] = [];
  let separateNextBlock = false;
  const lastLineIsBlank = () => output.length === 0 || output[output.length - 1]!.trim() === '';

  lines.forEach((line, index) => {
    const toolRef = toolRefs[index];
    if (toolRef) {
      // The backend pads markers with blank lines on top of the reply's own, so
      // the gap before a marker can be several blank lines wide.
      while (output.length > 0 && output[output.length - 1]!.trim() === '') output.pop();
      const replacement = visit(toolRef);
      if (replacement.length > 0) {
        if (!lastLineIsBlank()) output.push('');
        output.push(...replacement);
      }
      separateNextBlock = true;
      return;
    }

    if (separateNextBlock) {
      if (line.trim() === '') return;
      if (!lastLineIsBlank()) output.push('');
      separateNextBlock = false;
    }

    output.push(line);
  });

  while (output[0]?.trim() === '') output.shift();
  while (output.at(-1)?.trim() === '') output.pop();
  return output.join('\n');
};

export const stripToolMarkerLines = (scan: ToolMarkerScan): string =>
  replaceToolMarkerLines(scan, () => []);

// Keep indentation inside previews; only drop surrounding blank lines.
const asTraceCodeText = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const lines = splitLines(value);
  while (lines[0]!.trim() === '') lines.shift();
  while (lines[lines.length - 1]!.trim() === '') lines.pop();
  return lines.map((line) => line.trimEnd()).join('\n');
};

const toFencedCodeBlock = (text: string): string[] => {
  const longestBacktickRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  return [fence, ...text.split('\n'), fence];
};

// The copied Markdown stays English so pasted transcripts read the same
// regardless of the copier's interface language.
const formatToolCallMarkdown = (
  toolRef: ToolRefParseResult,
  event: ToolTraceEvent | undefined
): string[] => {
  const toolName = asTraceText(event?.tool_name) ?? toolRef.toolName;
  const argsPreview = asTraceCodeText(event?.args_preview);
  const resultPreview = asTraceCodeText(event?.result_preview);
  const traceType = asTraceText(event?.type);

  const notes: string[] = [];
  if (
    traceType === 'tool_call_started' ||
    (traceType !== 'tool_call_completed' && toolRef.pending)
  ) {
    notes.push('running');
  }
  if (!event) notes.push('details unavailable');
  if (event?.truncated === true) notes.push('preview truncated');

  const heading = `**${MINDROOM_TOOL_REF_ICON} Tool call ${toolRef.index}${
    notes.length > 0 ? ` (${notes.join(', ')})` : ''
  }**`;
  const command = argsPreview ? `${toolName}(${argsPreview})` : toolName;
  const lines = [heading, '', ...toFencedCodeBlock(command)];
  if (resultPreview) lines.push('', 'Result:', '', ...toFencedCodeBlock(resultPreview));
  return lines;
};

const expandToolMarkerLines = (
  scan: ToolMarkerScan,
  toolTraceEvents: ToolTraceEvent[] | undefined
): string =>
  replaceToolMarkerLines(scan, (toolRef) =>
    formatToolCallMarkdown(toolRef, toolTraceEvents?.[toolRef.index - 1])
  );

export type MessageCopyTexts = {
  text: string;
  /** Only present when it differs from `text`. */
  textWithToolCalls?: string;
};

/**
 * Copy texts for one message from its `scanToolMarkerLines` result;
 * bodies without displayed markers copy as-is.
 */
export const getMessageCopyTexts = (
  source: MessageCopyTextSource,
  scan: ToolMarkerScan | undefined
): MessageCopyTexts => {
  if (!scan) return { text: source.body };

  const textWithToolCalls = expandToolMarkerLines(scan, source.toolTraceEvents);
  // A reply made only of tool calls copies those calls instead of nothing.
  const text = stripToolMarkerLines(scan);
  return text ? { text, textWithToolCalls } : { text: textWithToolCalls };
};

export const resolveMessageCopyTexts = (
  content: Record<string, unknown>,
  originalContent: Record<string, unknown>,
  resolvedContent: Record<string, unknown> | undefined,
  toolRows: boolean
) => {
  const source = getMessageCopyTextSource(content, originalContent, resolvedContent);
  if (!source) return undefined;
  const scan = scanToolMarkerLines(
    source.body,
    source.formattedBody,
    source.plainBodyFallback,
    toolRows
  );
  return getMessageCopyTexts(source, scan);
};
