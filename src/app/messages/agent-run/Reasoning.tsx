import {
  use,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { ChildNode } from 'domhandler';
import { type HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { Icon, Icons } from 'folds';
import {
  LIVE_ACTIVITY_KEY,
  LIVE_COMPACTIONS_KEY,
  LIVE_REASONING_KEY,
  LIVE_REASONING_SEGMENTS_KEY,
} from '../live/useLiveReplyContent';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { ACTIVE_STREAM_STATUSES, getStreamStatusFromContent } from '../../matrix/protocol/aiRun';
import {
  COMPACTIONS_CONTENT_KEY,
  hasReplyEnded,
  readReplyCompactions,
  type ReplyCompaction,
} from '../../matrix/protocol/compactions';
import { revealDirectionControls } from '../../ui/directional';
import { useRevealOnOpen, useRevealTargets } from '../../ui/disclosureReveal';
import { OutlineComet } from './OutlineComet';
import { Outline } from './OutlineComet.css';
import {
  lastRecordedReasoningSegment,
  placeReasoningSegments,
  readReasoningSegments,
} from './reasoningSegments';
import {
  ReasoningSegmentsContext,
  ToolCallMessageContext,
  ToolCallsCogContext,
} from './toolCallStatus';
import { replyDisclosureScope, usePersistedDisclosure } from '../manualExpansionState';
import { CogRipple } from './ToolCallsFold.css';
import { MINDROOM_TOOL_REF_ICON } from '../html/blocks';
import { inspectRenderedToolCalls } from '../html/HtmlBlocks';
import { domContainsText, parseRenderedHtml } from './replyDomNodes';
import { useBodySanitizeOptions } from '../content/useBodySanitizeOptions';
import * as css from './Reasoning.css';
import { CompactionSeamsAt, ReasoningSegmentsAt, thoughtSeconds } from './ReasoningAnchors';

const NO_MARKERS: readonly number[] = [];
const NO_PLACEMENT: ReadonlyMap<number, readonly number[]> = new Map();
const CONTENTS = { display: 'contents' } as const;

/** Final reasoning the runtime stores on a finished reply. */
const MINDROOM_REASONING_KEY = 'io.mindroom.reasoning';

type FinalReasoning = {
  text: string;
  durationMs?: number;
  /** Where each segment of the text began, as the runtime wrote it (reasoningSegments.ts). */
  segments: unknown;
};

/** How long the bulb's comet keeps lapping after the live reasoning last grew. */
export const THINKING_GLOW_MS = 2000;

// The middle of the bulb's rim (folds' Bulb icon), which is 1.5 wide: a circle of radius 7.25 with
// the stem under it, drawn clockwise from where the stem's left side meets the circle.
const BULB_OUTLINE = 'M8.75 16.4807A7.25 7.25 0 1 1 15.25 16.4807V21.25H8.75Z';

/** Whether `value` changed in the last `holdMs`: false at first, true from a change to `holdMs`
 * after the last one. */
const useChangedRecently = (value: unknown, holdMs: number): boolean => {
  const [changed, setChanged] = useState(false);
  const last = useRef(value);
  useEffect(() => {
    if (Object.is(last.current, value)) return undefined;
    last.current = value;
    setChanged(true);
    const timer = setTimeout(setChanged, holdMs, false);
    return () => clearTimeout(timer);
  }, [value, holdMs]);
  return changed;
};

const parseFinalReasoning = (value: unknown): FinalReasoning | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const { text, duration_ms: durationMs, segments } = value as Record<string, unknown>;
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  return {
    text,
    durationMs:
      typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : undefined,
    segments,
  };
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

type ReasoningTopProps = {
  /** The reasoning line's label; without one the block shows only the cog's row, if any. */
  label: string | undefined;
  open: boolean;
  /** A comet laps the bulb, as it laps the cog while a call runs. */
  thinking: boolean;
  onToggle: () => void;
  bulbRef: RefObject<HTMLButtonElement | null>;
};

/**
 * The top of a reply: its reasoning line, with the bulb, which shows every reasoning segment where
 * it happened and hides them again, as the cog after it does the runs of tool calls; then the
 * compactions and the segments at the top. Without reasoning the cog has a row of its own, if the
 * reply has one; with a seam at the top too, both sit in a block that lays out its rows as if it
 * were not there, the block reasoning comes in, so an open card of that seam stays open then.
 */
function ReasoningTop({ label, open, thinking, onToggle, bulbRef }: ReasoningTopProps) {
  const cog = useContext(ToolCallsCogContext);
  // Each click sheds a ripple, as the cog's does: the count keys it, so a new one starts while the
  // last one fades.
  const [ripples, setRipples] = useState(0);
  if (label === undefined) {
    const cogRow = cog && <div className={css.CogRow}>{cog}</div>;
    if (!use(ReasoningSegmentsContext)?.compactionsAt.has(0)) return cogRow;
    return (
      <div style={CONTENTS}>
        {cogRow}
        <CompactionSeamsAt anchor={0} />
      </div>
    );
  }
  return (
    <div className={css.Reasoning}>
      <div className={css.Line}>
        {/* eslint-disable-next-line mindroom/no-raw-button -- The reasoning bulb anchors the disclosure ref and ripple in one compact row. */}
        <button
          ref={bulbRef}
          type="button"
          className={css.Toggle}
          data-message-disclosure-toggle=""
          aria-expanded={open}
          onClick={() => {
            setRipples((count) => count + 1);
            onToggle();
          }}
        >
          <span className={css.BulbIcon} data-thinking={thinking || undefined} aria-hidden>
            <Icon size="50" src={Icons.Bulb} className={css.Bulb} />
            {thinking && <OutlineComet outline={BULB_OUTLINE} width={1.5} />}
            {ripples > 0 && (
              <svg className={Outline} viewBox="0 0 24 24" fill="none">
                <path key={ripples} className={CogRipple} d={BULB_OUTLINE} />
              </svg>
            )}
          </span>
          <span className={css.Label}>{label}</span>
          <Icon size="50" src={Icons.ChevronRight} className={css.Chevron} aria-hidden />
        </button>
        {cog}
      </div>
      <CompactionSeamsAt anchor={0} />
      <ReasoningSegmentsAt anchor={0} />
    </div>
  );
}

// Tool names in the activity line are backticked identifiers; other backticks stay as sent.
const ACTIVITY_CODE = /`([^`\s<>]+)`/g;

const renderActivityLine = (line: string): ReactNode[] => {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  line.replace(ACTIVITY_CODE, (match, name: string, offset: number) => {
    if (offset > lastIndex) parts.push(revealDirectionControls(line.slice(lastIndex, offset)));
    parts.push(
      <code key={offset} className={css.ActivityCode}>
        {revealDirectionControls(name)}
      </code>
    );
    lastIndex = offset + match.length;
    return match;
  });
  if (lastIndex < line.length) parts.push(revealDirectionControls(line.slice(lastIndex)));
  return parts;
};

function LiveActivity({ text }: { text: string }) {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  return (
    <div style={{ marginTop: '0.25rem', opacity: 0.75, fontSize: '0.8125rem' }}>
      {lines.map((line, index) => (
        // Lines have no identity beyond their position in the status text.
        // eslint-disable-next-line react/no-array-index-key
        <div key={index}>{renderActivityLine(line)}</div>
      ))}
    </div>
  );
}

type ReplyReasoningProps = {
  content: Record<string, unknown>;
  /** The HTML the body renders, whose tool markers place the segments. */
  html: string | undefined;
  /** Pre-sanitized, pre-parsed DOM of the body (skips sanitize+parse fallback). */
  parsedDom?: readonly ChildNode[];
  /** Already-computed rendered tool call indexes from finished-work splitting. */
  toolCallIndexes?: readonly number[];
  htmlReactParserOptions: HTMLReactParserOptions;
  /** The reply body, or a layout that puts the reasoning chrome in its work slot. */
  children: ReactNode | ((wrapBody: (body: ReactNode) => ReactNode) => ReactNode);
};

export function ReplyReasoning({
  content,
  html,
  parsedDom,
  toolCallIndexes,
  htmlReactParserOptions,
  children,
}: ReplyReasoningProps) {
  const { t } = useTranslation();
  const final = parseFinalReasoning(content[MINDROOM_REASONING_KEY]);
  const liveText = nonEmptyString(content[LIVE_REASONING_KEY]);
  const status = getStreamStatusFromContent(content);
  const streaming = status === undefined || ACTIVE_STREAM_STATUSES.has(status);
  const live = liveText !== undefined && (!final || streaming) ? liveText : undefined;
  const activity = nonEmptyString(content[LIVE_ACTIVITY_KEY]);
  // The comet laps while the live reasoning comes or grows, and a little after: not when a reply
  // that has some already comes into view.
  const thinking = useChangedRecently(live, THINKING_GLOW_MS) && live !== undefined;
  const recorded = live === undefined ? final?.segments : content[LIVE_REASONING_SEGMENTS_KEY];
  const last = live === undefined ? undefined : lastRecordedReasoningSegment(live, recorded);
  // The body as it was when the segment the model writes was first seen to come or grow on screen.
  // More of the same segment keeps that body, so answer text in the frame of the segment's last
  // piece is the reply moving on. A new segment takes the body of its own frame, which holds what
  // came before it there: the tool call it followed, or text. So does every growth of reasoning
  // whose segments are not recorded, which is one segment that never ends.
  const { body } = content;
  const [grew, setGrew] = useState({ live, start: last?.start, html, body, seen: false });
  if (grew.live !== live) {
    const same = last !== undefined && last.start === grew.start;
    setGrew({
      live,
      start: last?.start,
      html: same ? grew.html : html,
      body: same ? grew.body : body,
      seen: live !== undefined,
    });
  }

  // The bulb starts closed on every reply, as the cog does, and stays as the reader left it when
  // the reply finishes. A closed bulb shows no reasoning, also while the model writes it: the label
  // and the comet say it thinks.
  const message = useContext(ToolCallMessageContext);
  const scope = replyDisclosureScope(message?.roomId, message?.eventId);
  const [open, setOpen] = usePersistedDisclosure(scope ? `${scope}reasoning` : undefined, false);
  const bulbRef = useRef<HTMLButtonElement>(null);
  const { register: registerSegment, getTargets } = useRevealTargets();
  const armReveal = useRevealOnOpen(open, bulbRef, getTargets);
  // Long replies put the bulb far above: a segment's rail and end button hide the thinking from
  // where the reader is, and give the focus to the bulb, which scrolls into view if it is off
  // screen.
  const hide = useCallback(() => {
    bulbRef.current?.focus();
    setOpen(false);
  }, [setOpen]);

  const text = live ?? final?.text;
  const segments = useMemo(
    () => (text === undefined ? [] : readReasoningSegments(text, recorded)),
    [text, recorded]
  );
  // While the reply streams its live frames say which compactions ran, ahead of its durable edits.
  const recordedCompactions = content[LIVE_COMPACTIONS_KEY] ?? content[COMPACTIONS_CONTENT_KEY];
  const compactions = useMemo(
    () => readReplyCompactions(recordedCompactions),
    [recordedCompactions]
  );
  const replyEnded = hasReplyEnded(content);
  // The calls the body draws as tool blocks, read from the renderer's own parse of the HTML it
  // renders. They place the segments an open bulb shows after calls and the compactions after
  // calls, and end the segment the model writes; the body is read for them only then.
  const sanitizeOptions = useBodySanitizeOptions();
  const readsCalls =
    (open && (segments.some(({ afterTool }) => afterTool > 0) || (grew.seen && !!last))) ||
    compactions.some(({ afterTool }) => afterTool > 0);
  const markers = useMemo(() => {
    if (!readsCalls) return NO_MARKERS;
    if (toolCallIndexes !== undefined) return toolCallIndexes;
    const dom =
      parsedDom !== undefined
        ? domContainsText(parsedDom, MINDROOM_TOOL_REF_ICON)
          ? parsedDom
          : undefined
        : html?.includes(MINDROOM_TOOL_REF_ICON)
          ? parseRenderedHtml(sanitizeCustomHtml(html, sanitizeOptions), htmlReactParserOptions)
          : undefined;
    return dom ? inspectRenderedToolCalls(dom, htmlReactParserOptions).indexes : NO_MARKERS;
  }, [readsCalls, toolCallIndexes, parsedDom, html, htmlReactParserOptions, sanitizeOptions]);
  // The model is writing its last segment from when the live reasoning comes or grows on screen
  // until the reply moves past it. A tool call that began after the segment did ends it, also when
  // its marker came in the frame of the segment's last piece, and so does a segment that has begun
  // without text yet. Answer text ends it too: the body is then other text and other HTML than when
  // the segment began. One of the two alone is a durable write of the same body (a checkpoint
  // names a code block's language, and spells a mention out), and a pause changes neither.
  const movedOn = grew.body !== body && (grew.html !== html || html === undefined);
  const ended = !!last && (last.blank || markers.some((marker) => marker > last.afterTool));
  const writing = live !== undefined && grew.seen && !movedOn && !ended;
  const liveIndex = open && writing ? segments.length - 1 : undefined;
  // A closed bulb shows no segment: nothing to place.
  const placement = useMemo(
    () => (open ? placeReasoningSegments(segments, markers) : NO_PLACEMENT),
    [open, segments, markers]
  );
  const compactionsAt = useMemo(() => {
    const at = new Map<number, ReplyCompaction[]>();
    placeReasoningSegments(compactions, markers).forEach((indices, anchor) =>
      at.set(
        anchor,
        indices.flatMap((index) => compactions[index] ?? [])
      )
    );
    return at;
  }, [compactions, markers]);
  const reasoning = useMemo(
    () => ({
      segments,
      placement,
      open,
      hide,
      liveIndex,
      htmlReactParserOptions,
      compactionsAt,
      replyEnded,
      registerSegment,
    }),
    [
      segments,
      placement,
      open,
      hide,
      liveIndex,
      htmlReactParserOptions,
      compactionsAt,
      replyEnded,
      registerSegment,
    ]
  );

  let label: string | undefined;
  if (live !== undefined) label = t('mindroomUi.messages.mindroomReasoning.thinking');
  else if (final) {
    label =
      final.durationMs === undefined
        ? t('mindroomUi.messages.mindroomReasoning.thought')
        : t('mindroomUi.messages.mindroomReasoning.thoughtFor', {
            count: thoughtSeconds(final.durationMs),
          });
  }

  const top = (
    <ReasoningTop
      label={label}
      open={open}
      thinking={thinking}
      onToggle={() => {
        if (!open) armReveal();
        setOpen(!open);
      }}
      bulbRef={bulbRef}
    />
  );
  const activityLine = activity !== undefined && <LiveActivity text={activity} />;
  // Reserve the same body slot as the reasoning, cog and activity come and go.
  const wrapBody = (body: ReactNode) => (
    <>
      {top}
      {body}
      {activityLine}
    </>
  );
  return (
    <ReasoningSegmentsContext value={reasoning}>
      {typeof children === 'function' ? children(wrapBody) : wrapBody(children)}
    </ReasoningSegmentsContext>
  );
}

/**
 * Wrap a reply body with the model's reasoning, its history compactions and the runtime's live
 * activity. Each compaction (`io.mindroom.compactions`, or `io.mindroom.live_compactions` while
 * the reply streams) shows as a seam where it ran, placed as the reasoning segments are. The
 * reasoning line above the body says how long the model thought, or that it thinks
 * (`io.mindroom.live_reasoning`, `io.mindroom.reasoning`); its bulb shows each reasoning segment
 * where it happened, at the top or after the tool calls of `html` it followed, and labels the one
 * being written as such. A closed bulb shows none, also while the model writes. The live activity
 * line (`io.mindroom.live_activity`) goes below the body. While the reply's tool calls are hidden,
 * their cog sits on the reasoning's line, or in its place above the body.
 */
export const withReasoning = (
  content: Record<string, unknown>,
  body: ReactNode,
  htmlReactParserOptions: HTMLReactParserOptions,
  // The body renderers pass their linkify options too; reasoning renders from Markdown.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _linkifyOpts?: LinkifyOpts,
  /** The HTML `body` renders; without it every segment shows at the top. */
  html?: string,
  parsedDom?: readonly ChildNode[],
  toolCallIndexes?: readonly number[]
): ReactNode => (
  <ReplyReasoning
    content={content}
    html={html}
    parsedDom={parsedDom}
    toolCallIndexes={toolCallIndexes}
    htmlReactParserOptions={htmlReactParserOptions}
  >
    {body}
  </ReplyReasoning>
);
