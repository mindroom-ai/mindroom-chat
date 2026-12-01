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
  MICROS_PER_USD,
  getAiRunInfo,
  getAiRunTokenCounts,
  type AiRunTokenCounts,
  getStreamStatusFromContent,
} from '../../matrix/protocol/aiRun';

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
  historyComplete: boolean;
  /** Senders whose cost metadata counts; anyone else can write the same keys. */
  isTrustedSender: (userId: string) => boolean;
  ignoredUserIds?: ReadonlySet<string>;
  getTimelineSet?: (event: MatrixEvent) => CostEditRelations | undefined;
};

export type CostEditRelations = Pick<EventTimelineSet, 'relations'> & {
  acceptsLiveEdit?: (edit: MatrixEvent) => boolean;
};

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

// Scope the row reader to this view's relations rather than its implicit sync lookup.
const scopedRelations = (id: string, base: CostEditRelations | undefined, copy = false) => {
  const synced = getSyncedEdit(id);
  const getChildEventsForEvent = (_id: string, relation: string, type: string) => {
    const live = base?.relations?.getChildEventsForEvent(id, relation, type)?.getRelations() ?? [];
    const edits =
      synced &&
      matchesEnum(type, EventType.RoomMessage) &&
      (base?.acceptsLiveEdit?.(synced) ?? true)
        ? [...live, synced]
        : live;
    return { getRelations: () => (copy ? edits.map(copyReadableEdit) : edits) };
  };
  return { relations: { getChildEventsForEvent } } as CostEditRelations;
};

export const getPendingCostEdits = (event: MatrixEvent, base: CostEditRelations | undefined) =>
  getPendingEdits('', event, scopedRelations(event.getId() ?? '', base));

/** The row resolver borrows into its chosen edit. Give it copies, not the SDK's edits. */
const readCostEdit = (id: string, event: MatrixEvent, base: CostEditRelations | undefined) => {
  const applied = getAppliedEdit(event);
  const target = applied ? new MatrixEvent(event.event) : event;
  if (applied) target.makeReplaced(copyReadableEdit(applied));
  return getEditedEvent('', target, scopedRelations(id, base, true));
};

// Replies that ended so, by their run's status or, on a terminal note without run metadata, their
// stream status: their usage can be unknown, and then the backend leaves the cost out. A completed
// run leaves it out only when it used no priced model, so it cost nothing.
const UNKNOWN_COST_ENDINGS = new Set(['cancelled', 'error', 'interrupted']);

export const summarizeThreadConversationCost = (
  events: readonly MatrixEvent[],
  { historyComplete, isTrustedSender, getTimelineSet, ignoredUserIds }: SummarizeOptions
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
    const content = getLatestMessageContent(event, shown);
    const run = getAiRunInfo(content);
    const replyTokens = run ? getAiRunTokenCounts(run) : {};
    const hasTokens = Object.keys(replyTokens).length > 0;
    const relations = scopedRelations(eventId, timelineSet);
    const pending = getPendingEdits('', event, relations);
    const originalUnreadable = isUnreadableYet(event);
    const unreadable =
      (!shown && originalUnreadable) ||
      (pending.length > 0 &&
        (hasUndecryptedNewerEdit('', event, relations, shown) ||
          pending.some((edit) => !shown || isEventOrderedAfter(edit, shown))));
    const olderUnreadable = (!!shown && originalUnreadable) || pending.length > 0;
    const endedEarly = [run?.status, getStreamStatusFromContent(content)].some(
      (ending) => ending && UNKNOWN_COST_ENDINGS.has(ending)
    );
    hasUnknownCost ||=
      unreadable ||
      (olderUnreadable &&
        run?.costUsd === undefined &&
        run?.subagentsCostUsd === undefined &&
        run?.costUnknown === undefined) ||
      run?.costUnknown === true ||
      (endedEarly && run?.costUnknown !== false && run?.costUsd === undefined);
    hasUnknownUsage ||=
      unreadable ||
      (olderUnreadable && !hasTokens) ||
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
  return {
    historyComplete,
    complete: historyComplete && !hasUnknownCost,
    byEventId,
    replies,
    tokensByEventId,
  };
};
