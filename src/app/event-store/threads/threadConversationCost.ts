import { EventType, MatrixEvent, type EventTimelineSet } from 'matrix-js-sdk';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  hasUndecryptedNewerEdit,
  isEventOrderedAfter,
  reactionOrEditEvent,
} from '../../matrix/room';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  AI_RUN_TOKEN_KINDS,
  getAiRunInfo,
  getAiRunTokenCounts,
  type AiRunTokenCounts,
  getStreamStatusFromContent,
} from '../../matrix/protocol/aiRun';
import { isThreadHistoryComplete, type ThreadSummaryHistory } from './threadSummaryTimeline';

type ConversationCostTotal = {
  usd: number;
  hasUnknownCost: boolean;
  /** Replies that carried a cost. */
  replyCount: number;
};

type ConversationTokenTotal = {
  counts: AiRunTokenCounts;
  hasUnknownUsage: boolean;
  /** Replies that reported tokens. */
  replyCount: number;
};

export type ThreadConversationCost = {
  historyComplete: boolean;
  /** Whether history and cost are both complete across the whole thread. */
  complete: boolean;
  /** The conversation's cost through each priced reply. */
  byEventId: ReadonlyMap<string, ConversationCostTotal>;
  /** Each priced reply's cost, its subagents' included, in thread order. */
  replies: readonly { eventId: string; usd: number }[];
  /**
   * The conversation's tokens by kind through each reply that reported any. Only a reply's own:
   * the metadata gives its subagents' cost, not their tokens.
   */
  tokensByEventId: ReadonlyMap<string, ConversationTokenTotal>;
};

type SummarizeOptions = {
  history: ThreadSummaryHistory;
  /** Senders whose cost metadata counts; anyone else can write the same keys. */
  isTrustedSender: (userId: string) => boolean;
  /** The content an event's row shows, after its latest edit. */
  getContent?: (event: MatrixEvent) => Record<string, unknown>;
  ignoredUserIds?: ReadonlySet<string>;
  getTimelineSet?: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
};

type EditRelations = Pick<EventTimelineSet, 'relations'>;

const copyReadableEdit = (edit: MatrixEvent): MatrixEvent => {
  if (isUnreadableYet(edit)) return edit;
  const content = edit.getContent();
  const revised = content['m.new_content'];
  return isRecord(revised)
    ? new MatrixEvent({
        ...edit.event,
        type: edit.getType(),
        content: { ...content, 'm.new_content': { ...revised } },
      })
    : edit;
};

/** The row resolver borrows into its chosen edit. Give it copies, not the SDK's edits. */
const readCostEdit = (id: string, event: MatrixEvent, base: EditRelations | undefined) => {
  const applied = getAppliedEdit(event);
  const target = applied ? new MatrixEvent(event.event) : event;
  if (applied) target.makeReplaced(copyReadableEdit(applied));
  const synced = getSyncedEdit(id);
  const getChildEventsForEvent = (eventId: string, relation: string, type: string) => ({
    getRelations: () =>
      [
        ...(base?.relations?.getChildEventsForEvent(eventId, relation, type)?.getRelations() ?? []),
        // Relations precede the sync candidate. On a tie the resolver picks the copy.
        ...(synced && matchesEnum(type, EventType.RoomMessage) ? [synced] : []),
      ].map(copyReadableEdit),
  });
  const relations = { relations: { getChildEventsForEvent } } as EditRelations;
  return getEditedEvent(id, target, relations);
};

// The backend rounds each cost to micro-dollars, so integer sums are exact.
const MICROS_PER_USD = 1_000_000;
// Replies that ended so, by their run's status or, on a terminal note without run metadata, their
// stream status: their usage can be unknown, and then the backend leaves the cost out. A completed
// run leaves it out only when it used no priced model, so it cost nothing.
const UNKNOWN_COST_ENDINGS = new Set(['cancelled', 'error', 'interrupted']);

export const summarizeThreadConversationCost = (
  events: readonly MatrixEvent[],
  { history, isTrustedSender, getTimelineSet, getContent, ignoredUserIds }: SummarizeOptions
): ThreadConversationCost | undefined => {
  const byEventId = new Map<string, ConversationCostTotal>();
  const replies: { eventId: string; usd: number }[] = [];
  let micros = 0;
  let replyCount = 0;
  let hasUnknownCost = false;
  let hasUnknownUsage = false;
  const tokensByEventId = new Map<string, ConversationTokenTotal>();
  let tokens: AiRunTokenCounts = {};
  let tokenReplyCount = 0;
  events.forEach((event) => {
    const eventId = event.getId();
    const sender = event.getSender() ?? '';
    // Edits and reactions carry no cost of their own; a reply's latest edit is read through it.
    if (!eventId || reactionOrEditEvent(event) || event.isRedacted()) return;
    if (!isTrustedSender(sender) || ignoredUserIds?.has(sender)) return;
    const timelineSet = getTimelineSet?.(event);
    const shown = readCostEdit(eventId, event, timelineSet);
    const content = getContent?.(event) ?? getLatestMessageContent(event, shown);
    const run = getAiRunInfo(content);
    const replyTokens = run ? getAiRunTokenCounts(run) : {};
    const hasTokens = Object.keys(replyTokens).length > 0;
    const pending = getPendingEdits(eventId, event, timelineSet);
    const unreadable =
      isUnreadableYet(event) ||
      (pending.length > 0 &&
        (hasUndecryptedNewerEdit(eventId, event, timelineSet, shown) ||
          pending.some((edit) => !shown || isEventOrderedAfter(edit, shown))));
    const endedEarly = [run?.status, getStreamStatusFromContent(content)].some(
      (ending) => ending && UNKNOWN_COST_ENDINGS.has(ending)
    );
    hasUnknownCost ||=
      unreadable ||
      (pending.length > 0 &&
        run?.costUsd === undefined &&
        run?.subagentsCostUsd === undefined &&
        run?.costUnknown === undefined) ||
      run?.costUnknown === true ||
      (endedEarly && run?.costUnknown !== false && run?.costUsd === undefined);
    hasUnknownUsage ||=
      unreadable ||
      (pending.length > 0 && !hasTokens) ||
      (endedEarly && run?.inputTokens === undefined && run?.outputTokens === undefined);
    if (hasTokens) {
      // A copy, since each reply keeps the sum through it.
      tokens = { ...tokens };
      AI_RUN_TOKEN_KINDS.forEach((kind) => {
        const count = replyTokens[kind];
        if (count) tokens[kind] = (tokens[kind] ?? 0) + count;
      });
      tokenReplyCount += 1;
      tokensByEventId.set(eventId, {
        counts: tokens,
        replyCount: tokenReplyCount,
        hasUnknownUsage,
      });
    }
    // A reply's spend is its own cost plus its subagents'; either alone prices it.
    const costs = [run?.costUsd, run?.subagentsCostUsd].filter(
      (usd): usd is number => usd !== undefined
    );
    if (costs.length === 0) return;
    const replyMicros = costs.reduce((sum, usd) => sum + Math.round(usd * MICROS_PER_USD), 0);
    micros += replyMicros;
    replyCount += 1;
    replies.push({ eventId, usd: replyMicros / MICROS_PER_USD });
    byEventId.set(eventId, { usd: micros / MICROS_PER_USD, replyCount, hasUnknownCost });
  });
  if (replyCount === 0 && tokenReplyCount === 0) return undefined;
  const historyComplete = isThreadHistoryComplete(history);
  return {
    historyComplete,
    complete: historyComplete && !hasUnknownCost,
    byEventId,
    replies,
    tokensByEventId,
  };
};
