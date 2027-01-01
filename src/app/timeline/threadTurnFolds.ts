import type { MatrixEvent } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import {
  parseWorkflowRunCard,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';
import { readTriggerHealth } from '../matrix/protocol/triggerHealth';
import { pickRenderer } from '../plugins/messageRenderers';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { isTrustedAgentSender } from '../matrix/protocol/untrustedContent';
import { planFolds } from './membershipFolds';
import type { ThreadActivityFoldData } from './quietUpdateFolds';
import type { FoldBreakRow } from './timelineRowFold';
import { isTrustedMindroomAgent, type RoomTrustContext } from '../matrix/protocol/agentTrustStore';

/**
 * Who wrote a thread row, for its turns: a person's message or sticker starts a turn, an agent's
 * message can answer one, and a row that cannot tell (a message not decrypted, whoever sent it: an
 * agent's could be its answer) keeps its turn unfolded. Other rows (approval cards, state notices)
 * are neither. A redacted message keeps only its sender, as the minimap reads it.
 */
type ThreadRowAuthor = 'person' | 'agent' | 'unknown' | 'none';

export const threadRowAuthor = (
  event: MatrixEvent,
  viewerId?: string,
  room?: RoomTrustContext
): ThreadRowAuthor => {
  if (event.getStateKey() !== undefined) return 'none';
  const kind = getTimelineMessageKind(event);
  if (kind !== 'message' && kind !== 'sticker' && kind !== 'encrypted') return 'none';
  const fromAgent = viewerId
    ? isTrustedMindroomAgent(event.getSender(), viewerId, room)
    : isTrustedAgentSender(event.getSender(), event.getRoomId?.());
  if (event.isRedacted()) return fromAgent ? 'agent' : 'person';
  if (kind === 'encrypted' || event.isDecryptionFailure?.()) return 'unknown';
  return fromAgent ? 'agent' : 'person';
};

/**
 * Whether a row stays visible in a folded turn (`ThreadTurnRules.keepsRow`): plugin cards,
 * notices with buttons, and agent trigger health notices.
 */
export const isTurnCard = (
  event: MatrixEvent,
  content: Record<string, unknown>,
  config: ClientConfig | undefined,
  viewerId: string | undefined,
  room?: RoomTrustContext
): boolean => {
  // As RenderMessageContent hands the row to its renderers.
  const row = {
    eventId: event.getId(),
    roomId: event.getRoomId(),
    type: event.getType(),
    sender: event.getSender() ?? '',
    content,
  };
  // As renderAgentMessageContent draws a notice's action as a button. It keeps an edited one too,
  // whose action may no longer draw: a row in view that need not be beats a card folded away.
  const action = content.msgtype === 'm.notice' && !!content[CHAT_UI_ACTION_KEY];
  return (
    action ||
    (WORKFLOW_RUN_CONTENT_KEY in content &&
      isTrustedMindroomAgent(event.getSender(), viewerId, room) &&
      !!parseWorkflowRunCard(content)) ||
    (readTriggerHealth(content) !== null && threadRowAuthor(event, viewerId, room) === 'agent') ||
    !!pickRenderer(config, row, viewerId)
  );
};

/** A finished turn's intermediate rows or a run of scheduled prompts. */
export type ThreadTurnFold = {
  /** The group's rows in order; the first draws the break. */
  hiddenIds: readonly string[];
  /** How many of them are messages, not quiet markers: what the break counts. */
  count: number;
  scheduled?: { firstTs: number; lastTs: number };
  quiet?: { lastTs: number };
  activity?: ThreadActivityFoldData;
};

export type ScheduledTurnRules = {
  qualifies: (event: MatrixEvent) => boolean;
  isSkipped: (event: MatrixEvent) => boolean;
  breakBefore?: (event: MatrixEvent, index: number) => boolean;
};

export type ThreadTurnRules = {
  scheduled?: ScheduledTurnRules;
  /** A row that ends the turn before it and starts its own: a person's message, a wake-up. */
  startsTurn: (event: MatrixEvent) => boolean;
  /** A visible anchor, such as a direct reply or card, which separates foldable groups. */
  keepsRow: (event: MatrixEvent) => boolean;
  /** A row that renders nothing here already: another plan, a plugin, an ignored sender. */
  isSkipped: (event: MatrixEvent) => boolean;
  /** An agent's message that can answer a turn: neither a quiet marker nor a notice. */
  isAnswer: (event: MatrixEvent) => boolean;
  /**
   * How well such a message answers, the lowest best: 0 a run's reply, which an agent sends as its
   * run starts, so what it posts while it works comes after it; 1 another message; 2 an attachment.
   */
  answerRank: (event: MatrixEvent) => 0 | 1 | 2;
  /** A row that renders as a quiet marker line, such as the thread's title. */
  isQuietMarker: (event: MatrixEvent) => boolean;
  /** A row owned by the separate quiet update disclosure. */
  isQuietUpdate?: (event: MatrixEvent) => boolean;
  /** A row that keeps its turn unfolded: a reply still streaming, a request waiting on the reader. */
  holdsTurn: (event: MatrixEvent) => boolean;
  /** Rows that must stay in view: one the route or a jump opened, one a fork's line sits on. */
  pinnedIds: ReadonlySet<string>;
  /** The thread still works on its newest turn: a reply streams, a background job runs. */
  lastTurnBusy: boolean;
};

/** A group with fewer messages than this stays visible. */
const MIN_FOLDED_MESSAGES = 2;

/**
 * A turn runs from a person's message or a wake-up to the next.
 * Its answer is the last agent message of the best `answerRank`, and everything after it stays visible.
 * Before the answer, visible anchors split the rows into groups that fold if they have at least two messages.
 * Quiet updates split groups and cap folding at the last strong real answer within the ordinary range.
 * Unfinished turns and turns that would hide a pinned row stay unfolded.
 * Edits and reactions take no part.
 * Skipped rows can hold the turn but cannot be grouped.
 * Scheduled prompts fold separately, even if their turns have not finished.
 */
export const planThreadTurnFolds = (
  events: readonly MatrixEvent[],
  rules: ThreadTurnRules
): ThreadTurnFold[] => {
  const { scheduled } = rules;
  const folds: ThreadTurnFold[] = scheduled
    ? planFolds(events, scheduled, 1, (event) =>
        scheduled.qualifies(event) ? event : undefined
      ).map(({ eventIds, values }) => ({
        hiddenIds: eventIds,
        count: eventIds.length,
        scheduled: { firstTs: values[0]!.getTs(), lastTs: values.at(-1)!.getTs() },
      }))
    : [];
  const foldTurn = (start: number, end: number, lastTurn: boolean) => {
    if (!events[start]?.getId() || (lastTurn && rules.lastTurnBusy)) return;
    const rows: MatrixEvent[] = [];
    for (let index = start + 1; index < end; index += 1) {
      const event = events[index];
      if (!event || isRowlessTimelineEvent(event)) continue;
      if (rules.holdsTurn(event)) return;
      if (!rules.isSkipped(event)) rows.push(event);
    }
    let answerAt = -1;
    let answerRank = Infinity;
    rows.forEach((event, index) => {
      if (!rules.isAnswer(event)) return;
      const rank = rules.answerRank(event);
      if (rank > answerRank) return;
      answerAt = index;
      answerRank = rank;
    });
    const { isQuietUpdate } = rules;
    const foldUntil =
      isQuietUpdate && rows.some(isQuietUpdate)
        ? rows.findLastIndex(
            (event, index) =>
              index <= answerAt &&
              !isQuietUpdate(event) &&
              rules.isAnswer(event) &&
              (rules.answerRank(event) === 0 || rules.keepsRow(event))
          )
        : answerAt;
    if (foldUntil < 0) return;
    const groups: ThreadTurnFold[] = [];
    let group: MatrixEvent[] = [];
    const finishGroup = () => {
      const count = group.filter((event) => !rules.isQuietMarker(event)).length;
      if (count >= MIN_FOLDED_MESSAGES) {
        const hiddenIds = group.flatMap((event) => event.getId() ?? []);
        if (
          !hiddenIds[0] ||
          hiddenIds.length !== group.length ||
          hiddenIds.some((id) => rules.pinnedIds.has(id))
        ) {
          return false;
        }
        groups.push({ hiddenIds, count });
      }
      group = [];
      return true;
    };
    for (const [index, event] of rows.entries()) {
      if (index === foldUntil) break;
      if (!isQuietUpdate?.(event) && !rules.keepsRow(event)) group.push(event);
      else if (!finishGroup()) return;
    }
    // A pin in any foldable group keeps the whole turn open.
    if (finishGroup()) for (const fold of groups) folds.push(fold);
  };
  let turnStart: number | undefined;
  events.forEach((event, index) => {
    // A scheduled prompt already starts an ordinary turn, so it cannot be in both folds.
    if (!rules.startsTurn(event)) return;
    if (turnStart !== undefined) foldTurn(turnStart, index, false);
    turnStart = index;
  });
  if (turnStart !== undefined) foldTurn(turnStart, events.length, true);
  return folds;
};

type ThreadTurnBreak = {
  fold: ThreadTurnFold;
  open: boolean;
  /** Dated disclosures take part in the row context walk instead of their source rows. */
  row?: FoldBreakRow & { lastTs: number };
};

/** What the open thread shows of its fold groups, with the reader's choice for each. */
export type ThreadTurnFoldView = {
  /** Unprojected members of closed groups or activity disclosures. */
  hiddenIds: ReadonlySet<string>;
  /** Each group's break, under the ID of its first row. */
  breaks: ReadonlyMap<string, ThreadTurnBreak>;
  closedBreakKeys: ReadonlySet<string>;
  /** The break representing each folded member, including the first. */
  closedAnchorById: ReadonlyMap<string, string>;
};

export const EMPTY_TURN_FOLD_VIEW: ThreadTurnFoldView = {
  hiddenIds: new Set(),
  breaks: new Map(),
  closedBreakKeys: new Set(),
  closedAnchorById: new Map(),
};

export const closedTurnRow = (view: ThreadTurnFoldView | undefined, id: string) => {
  const anchorId = view?.closedAnchorById.get(id);
  return anchorId ? { anchorId, row: view?.breaks.get(anchorId)?.row } : undefined;
};

/** The rows `folds` hide and their breaks, a group open where `isOpen` says so. */
export const viewThreadTurnFolds = (
  folds: readonly ThreadTurnFold[],
  isOpen: (fold: ThreadTurnFold) => boolean
): ThreadTurnFoldView => {
  if (folds.length === 0) return EMPTY_TURN_FOLD_VIEW;
  const hiddenIds = new Set<string>();
  const breaks = new Map<string, ThreadTurnBreak>();
  const closedBreakKeys = new Set<string>();
  const closedAnchorById = new Map<string, string>();
  for (const fold of folds) {
    const breakRowId = fold.hiddenIds[0];
    if (!breakRowId) continue;
    const open = isOpen(fold);
    const state: ThreadTurnBreak = { fold, open };
    breaks.set(breakRowId, state);
    if (open && !fold.activity) continue;
    if (!open) closedBreakKeys.add(breakRowId);
    for (const id of fold.hiddenIds) {
      closedAnchorById.set(id, breakRowId);
      if (id !== breakRowId) hiddenIds.add(id);
    }
    const dated = fold.scheduled ?? fold.quiet ?? fold.activity;
    if (dated) {
      state.row = {
        dated: true,
        unread: true,
        replyAnchorId: fold.scheduled && (fold.hiddenIds.at(-1) ?? breakRowId),
        lastTs: dated.lastTs,
      };
    }
  }
  return { hiddenIds, breaks, closedBreakKeys, closedAnchorById };
};
