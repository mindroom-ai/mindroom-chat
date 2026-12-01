import { Direction, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  reactionOrEditEvent,
} from '../../matrix/room';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { parseThreadForkRef } from './threadFork';
import {
  AI_RUN_TOKEN_KINDS,
  getAiRunInfo,
  getAiRunTokenCounts,
  type AiRunTokenCounts,
  getStreamStatusFromContent,
} from '../../matrix/protocol/aiRun';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { hasLoadedEveryThreadReply } from './threadUtils';
import { getLinkedTimelines, getThreadTimelineEvents } from '../timeline/linkedTimelines';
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

// The backend rounds each cost to micro-dollars, so integer sums are exact.
const MICROS_PER_USD = 1_000_000;
// Replies that ended so, by their run's status or, on a terminal note without run metadata, their
// stream status: their usage can be unknown, and then the backend leaves the cost out. A completed
// run leaves it out only when it used no priced model, so it cost nothing.
const UNKNOWN_COST_ENDINGS = new Set(['cancelled', 'error', 'interrupted']);

export const summarizeThreadConversationCost = (
  events: readonly MatrixEvent[],
  {
    history,
    isTrustedSender,
    getTimelineSet,
    getContent = (event) =>
      getLatestMessageContent(
        event,
        getEditedEvent(event.getId() ?? '', event, getTimelineSet?.(event))
      ),
    ignoredUserIds,
  }: SummarizeOptions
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
    const content = getContent(event);
    const run = getAiRunInfo(content);
    const unreadable =
      isUnreadableYet(event) || getPendingEdits(eventId, event, getTimelineSet?.(event)).length > 0;
    const endedEarly = [run?.status, getStreamStatusFromContent(content)].some(
      (ending) => ending && UNKNOWN_COST_ENDINGS.has(ending)
    );
    hasUnknownCost ||=
      unreadable ||
      run?.costUnknown === true ||
      (endedEarly && run?.costUnknown !== false && run?.costUsd === undefined);
    hasUnknownUsage ||=
      unreadable ||
      (endedEarly && run?.inputTokens === undefined && run?.outputTokens === undefined);
    const replyTokens: AiRunTokenCounts = run ? getAiRunTokenCounts(run) : {};
    if (Object.keys(replyTokens).length > 0) {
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

/**
 * What the replies a thread holds cost, for a surface that shows the thread without opening it.
 * It sums every linked segment the SDK holds. Without the open thread's session, the sum is
 * complete only when the oldest segment shows the SDK paged back to the start: it begins at the
 * root, which the SDK puts there only then, and holds no older page. Only agents' cost counts.
 */
export const summarizeLoadedThreadCost = (
  thread: Thread,
  viewerId: string | undefined,
  ignoredUserIds?: ReadonlySet<string>
): ThreadConversationCost | undefined => {
  const timelines = getLinkedTimelines(thread.getUnfilteredTimelineSet().getLiveTimeline());
  const events = getThreadTimelineEvents(thread);
  return summarizeThreadConversationCost(events, {
    history: {
      sdkLoaded:
        hasLoadedEveryThreadReply(thread, events) &&
        !timelines.at(-1)?.getPaginationToken(Direction.Forward),
      canPaginateBack: typeof timelines[0]?.getPaginationToken(Direction.Backward) === 'string',
      hasMoreCachedBack: false,
      prefixComplete:
        !!thread.rootEvent &&
        !isUnreadableYet(thread.rootEvent) &&
        !parseThreadForkRef(thread.rootEvent.getOriginalContent()),
    },
    isTrustedSender: (userId) => isMindroomAgentUserIdForViewer(userId, viewerId),
    ignoredUserIds,
    getTimelineSet: () => thread.timelineSet,
  });
};
