import type { MatrixEvent } from 'matrix-js-sdk';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { isTrustedAgentSender } from '../matrix/protocol/untrustedContent';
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
  const kind = getTimelineMessageKind(event.getType());
  if (kind !== 'message' && kind !== 'sticker' && kind !== 'encrypted') return 'none';
  const fromAgent = viewerId
    ? isTrustedMindroomAgent(event.getSender(), viewerId, room)
    : isTrustedAgentSender(event.getSender(), event.getRoomId?.());
  if (event.isRedacted()) return fromAgent ? 'agent' : 'person';
  if (kind === 'encrypted' || event.isDecryptionFailure?.()) return 'unknown';
  return fromAgent ? 'agent' : 'person';
};

/**
 * A finished turn of an open thread whose rows between the person's message and the agent's
 * answer fold behind one break (`TurnBreak`), as a long reply folds its work (`FinishedWorkFold`).
 */
export type ThreadTurnFold = {
  /** The row that starts the turn (`startsTurn`): the reader's choice is kept under its ID. */
  key: string;
  /** The rows between that row and the answer, but cards, in order; the first draws the break. */
  hiddenIds: readonly string[];
  /** How many of them are messages, not quiet markers: what the break counts. */
  count: number;
};

export type ThreadTurnRules = {
  /** A row that ends the turn before it and starts its own: a person's message, a wake-up. */
  startsTurn: (event: MatrixEvent) => boolean;
  /** A card the reader opens, which stays in view where it is, its turn folded or not. */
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
  /** A row that keeps its turn unfolded: a reply still streaming, a request waiting on the reader. */
  holdsTurn: (event: MatrixEvent) => boolean;
  /** Rows that must stay in view: one the route or a jump opened, one a fork's line sits on. */
  pinnedIds: ReadonlySet<string>;
  /** The thread still works on its newest turn: a reply streams, a background job runs. */
  lastTurnBusy: boolean;
};

/** Fewer messages than this between a turn's question and its answer leave the turn unfolded. */
const MIN_FOLDED_MESSAGES = 2;

/**
 * The turns of an open thread's rows (`events`, in order) that fold. A turn runs from a person's
 * message or a wake-up to the next. Its answer is its last agent message of the best `answerRank`:
 * its last run's reply, else its last message that is not an attachment, else its last message.
 * The rows after it (what the run posted as it worked, attachments, quiet markers) stay, and the
 * rows before it but cards fold once at least `MIN_FOLDED_MESSAGES` of them are messages. A
 * turn that is not finished (a row holds it, or it is the newest while the thread works) or that
 * would hide a pinned row stays unfolded. Rows without one of their own (edits, reactions) and
 * rows other plans hide take no part.
 */
export const planThreadTurnFolds = (
  events: readonly MatrixEvent[],
  rules: ThreadTurnRules
): ThreadTurnFold[] => {
  const folds: ThreadTurnFold[] = [];
  const foldTurn = (start: number, end: number, lastTurn: boolean) => {
    const key = events[start]?.getId();
    if (!key || (lastTurn && rules.lastTurnBusy)) return;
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
    if (answerAt < 0) return;
    const hidden = rows.slice(0, answerAt).filter((event) => !rules.keepsRow(event));
    const hiddenIds = hidden.flatMap((event) => event.getId() ?? []);
    if (hiddenIds.length !== hidden.length || hiddenIds.some((id) => rules.pinnedIds.has(id))) {
      return;
    }
    const count = hidden.filter((event) => !rules.isQuietMarker(event)).length;
    if (count < MIN_FOLDED_MESSAGES) return;
    folds.push({ key, hiddenIds, count });
  };
  let turnStart: number | undefined;
  events.forEach((event, index) => {
    if (!rules.startsTurn(event)) return;
    if (turnStart !== undefined) foldTurn(turnStart, index, false);
    turnStart = index;
  });
  if (turnStart !== undefined) foldTurn(turnStart, events.length, true);
  return folds;
};

/** What the open thread shows of its folding turns, with the reader's choice for each. */
export type ThreadTurnFoldView = {
  /** Rows of closed turns sized as nothing: all but the first, which draws its turn's break. */
  hiddenIds: ReadonlySet<string>;
  /** Each turn's break, under the ID of the row that draws it (its first hidden row). */
  breaks: ReadonlyMap<string, { fold: ThreadTurnFold; open: boolean }>;
};

export const EMPTY_TURN_FOLD_VIEW: ThreadTurnFoldView = { hiddenIds: new Set(), breaks: new Map() };

/** The rows `folds` hide and their breaks, a turn open where `isOpen` says so. */
export const viewThreadTurnFolds = (
  folds: readonly ThreadTurnFold[],
  isOpen: (fold: ThreadTurnFold) => boolean
): ThreadTurnFoldView => {
  if (folds.length === 0) return EMPTY_TURN_FOLD_VIEW;
  const hiddenIds = new Set<string>();
  const breaks = new Map<string, { fold: ThreadTurnFold; open: boolean }>();
  folds.forEach((fold) => {
    const open = isOpen(fold);
    if (!open) fold.hiddenIds.slice(1).forEach((id) => hiddenIds.add(id));
    const breakRowId = fold.hiddenIds[0];
    if (breakRowId) breaks.set(breakRowId, { fold, open });
  });
  return { hiddenIds, breaks };
};
