import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { useThreadApprovals } from '../approvals/ThreadApprovalProvider';
import { isEventStreaming } from '../event-store/threads/useThreadStreamingState';
import type { ThreadBackgroundState } from '../matrix/protocol/threadBackgroundJobs';
import { getEventReactions, reactionOrEditEvent } from '../matrix/room';
import { roomTrustContextFor, type RoomTrustContext } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { isAutomationTurnSource } from '../matrix/protocol/triggerWake';
import {
  readInteractiveQuestion,
  readRoomQuestionAnswer,
} from '../matrix/protocol/interactiveQuestion';
import {
  MINDROOM_SECRET_REQUEST_KEY,
  effectiveSecretRequestStatus,
  parseSecretRequestContent,
} from '../matrix/protocol/secretRequest';
import {
  planThreadTurnFolds,
  threadRowAuthor,
  isTurnCard,
  viewThreadTurnFolds,
  type ScheduledTurnRules,
  type ThreadTurnFold,
  type ThreadTurnFoldView,
} from './threadTurnFolds';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import type { ThreadReadingMemory } from './roomTimelineScroll';
import { genuineReplyEventId } from './timelineRowFold';
import { isFoldOpen, toggleFoldIds, type QuietUpdateFold } from './membershipFolds';
import { EMPTY_QUIET_PLAN, type QuietUpdatePlan } from './quietUpdateFolds';

type TurnRowContext = {
  room: Room;
  timelineSet: EventTimelineSet;
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  /** The thread's approvals that wait for a decision (ThreadApprovalProvider). */
  pendingApprovalIds: ReadonlySet<string> | undefined;
  viewerId: string | undefined;
  now: number;
};

/**
 * Whether a thread row keeps its turn unfolded (`ThreadTurnRules.holdsTurn`): it cannot tell who
 * wrote it, it is an approval or a secret request that waits for the reader, an agent's reply
 * that says it streams, or an agent's question no reaction answered.
 */
export const turnRowWaits = (
  event: MatrixEvent,
  { room, timelineSet, getContent, pendingApprovalIds, viewerId, now }: TurnRowContext
): boolean => {
  const eventId = event.getId() ?? '';
  const author = threadRowAuthor(event, viewerId, roomTrustContextFor(event.getRoomId?.(), room));
  if (author === 'unknown') return true;
  if (pendingApprovalIds?.has(eventId)) return true;
  if (MINDROOM_SECRET_REQUEST_KEY in event.getOriginalContent()) {
    const request = parseSecretRequestContent(getContent(event));
    if (request && effectiveSecretRequestStatus(request, now) === 'pending') return true;
  }
  if (author !== 'agent') return false;
  // A reply that says it streams has not finished: its turn folds once it says it ended.
  // One whose writer died mid-stream keeps holding: its turn shows whole, as without folds.
  if (isEventStreaming(event, getEventReactions(timelineSet, eventId), timelineSet)) return true;
  // A question waits until a reaction answers it, as its card reads it (QuestionCard), whatever
  // the person wrote since.
  const question = readInteractiveQuestion(getContent(event), event.getOriginalContent());
  return !!question && !readRoomQuestionAnswer(room, eventId, question, viewerId);
};

/**
 * Whether a row can answer its turn (`ThreadTurnRules.isAnswer`): an agent's message, as it shows
 * now, that is not redacted, not a notice and not a quiet marker.
 */
export const isTurnAnswer = (
  event: MatrixEvent,
  getContent: (event: MatrixEvent) => Record<string, unknown>,
  isQuietMarker: (event: MatrixEvent) => boolean,
  viewerId?: string,
  room?: RoomTrustContext
): boolean =>
  threadRowAuthor(event, viewerId, room) === 'agent' &&
  !event.isRedacted() &&
  !isQuietMarker(event) &&
  getContent(event).msgtype !== 'm.notice';

const ATTACHMENT_MSGTYPES: readonly unknown[] = ['m.image', 'm.file', 'm.video', 'm.audio'];

/**
 * How well a row answers its turn (`ThreadTurnRules.answerRank`), as it shows now: 0 a reply
 * that carries its run's metadata, 1 another message, 2 an attachment.
 */
export const turnAnswerRank = (
  event: MatrixEvent,
  getContent: (event: MatrixEvent) => Record<string, unknown>
): 0 | 1 | 2 => {
  const content = getContent(event);
  if (getAiRunInfo(content)) return 0;
  return ATTACHMENT_MSGTYPES.includes(content.msgtype) ? 2 : 1;
};

/**
 * Whether a row starts its turn (`ThreadTurnRules.startsTurn`): a person's message, or MindRoom's
 * wake-up, rowless or hidden too: a schedule, an external trigger, a hook's dispatch, a plugin's
 * relay for a person (a comment on a document). A job's follow-up posts nothing: it stays in turn.
 */
export const startsTurn = (
  event: MatrixEvent,
  viewerId?: string,
  room?: RoomTrustContext
): boolean => {
  // As sent: an edit does not move a turn's start, nor start one.
  if (reactionOrEditEvent(event)) return false;
  if (isAutomationTurnSource(event.getOriginalContent())) return true;
  return !isRowlessTimelineEvent(event) && threadRowAuthor(event, viewerId, room) === 'person';
};

type UseThreadTurnFoldsOptions = {
  room: Room;
  /** Only an open thread folds its turns. */
  threadId: string | undefined;
  /** The thread's rows, in order. */
  events: readonly MatrixEvent[];
  viewerId: string | undefined;
  /** What a row shows, its latest edit included. */
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  timelineSet: EventTimelineSet;
  /** A row hidden by timeline visibility rules or the title plan, before folding turns. */
  isSkipped: (event: MatrixEvent) => boolean;
  /** As the renderer reads a quiet marker row (`isQuietMarkerRow`). */
  isQuietMarker: (event: MatrixEvent) => boolean;
  /** Rows that must stay in view (`ThreadTurnRules.pinnedIds`). */
  pinnedIds: ReadonlySet<string>;
  /** The thread's live background jobs, which work on its newest turn (`threadBackgroundJobs`). */
  backgroundState: ThreadBackgroundState | undefined;
  readingMemory?: ThreadReadingMemory;
  scheduled?: ScheduledTurnRules;
  quietFolds?: readonly QuietUpdateFold[];
  activityPlan?: QuietUpdatePlan;
  revealTarget?: { eventId?: string };
};

/**
 * The open thread's fold groups, each with its own disclosure state.
 * The choice lives with the timeline, so it lasts while the rows remount.
 */
export const useThreadTurnFolds = ({
  room,
  threadId,
  events,
  viewerId,
  getContent,
  timelineSet,
  isSkipped,
  isQuietMarker,
  pinnedIds,
  backgroundState,
  readingMemory,
  scheduled,
  quietFolds = EMPTY_QUIET_PLAN.quietFolds,
  activityPlan = EMPTY_QUIET_PLAN,
  revealTarget,
}: UseThreadTurnFoldsOptions): {
  view: ThreadTurnFoldView;
  toggle: (fold: ThreadTurnFold) => void;
  openForEvent: (eventId: string) => void;
  foldIntent: ReadonlySet<string>;
} => {
  const pendingApprovalIds = useThreadApprovals()?.pendingEventIds;
  const config = usePluginClientConfig();
  // A reply streaming in the newest turn holds it from its own row (`holdsTurn`).
  const lastTurnBusy =
    !!backgroundState?.hasBackgroundJob || !!backgroundState?.hasBackgroundApproval;
  const trustVersion = useAgentTrustVersion();
  const folds = useMemo(() => {
    void trustVersion;
    const roomFor = (event: MatrixEvent) => roomTrustContextFor(event.getRoomId?.(), room);
    if (!threadId) return [];
    // Direct replies use the original wire relation, not the edited body used for ranking.
    // A target outside loaded history or not yet decrypted could be a person's message.
    const knownNonPersonIds = new Set<string>();
    for (const event of events) {
      const id = event.getId();
      if (!id) continue;
      const author = threadRowAuthor(event, viewerId, roomFor(event));
      if (isRowlessTimelineEvent(event) || author === 'agent' || author === 'none') {
        knownNonPersonIds.add(id);
      }
    }
    const now = Date.now();
    const quietIds = new Set(quietFolds.flatMap((fold) => fold.eventIds));
    const inQuietFold = (event: MatrixEvent) => quietIds.has(event.getId() ?? '');
    const inActivityFold = (event: MatrixEvent) =>
      activityPlan.claimedActivityIds.has(event.getId() ?? '');
    const isAnswer = (event: MatrixEvent) =>
      !inActivityFold(event) &&
      isTurnAnswer(event, getContent, isQuietMarker, viewerId, roomFor(event));
    const turns = planThreadTurnFolds(events, {
      scheduled: scheduled && {
        ...scheduled,
        qualifies: (event) =>
          !inQuietFold(event) && !inActivityFold(event) && scheduled.qualifies(event),
      },
      startsTurn: (event) => startsTurn(event, viewerId, roomFor(event)),
      keepsRow: (event) => {
        if (inActivityFold(event)) return true;
        const targetId = genuineReplyEventId(event);
        return (
          (!!targetId && !knownNonPersonIds.has(targetId) && isAnswer(event)) ||
          isTurnCard(event, getContent(event), config, viewerId, roomFor(event))
        );
      },
      isSkipped,
      isAnswer,
      answerRank: (event) => turnAnswerRank(event, getContent),
      isQuietMarker,
      isQuietUpdate: (event) =>
        inQuietFold(event) ||
        (inActivityFold(event) && !activityPlan.claimedWorkflowIds.has(event.getId()!)),
      holdsTurn: (event) =>
        turnRowWaits(event, { room, timelineSet, getContent, pendingApprovalIds, viewerId, now }),
      pinnedIds,
      lastTurnBusy,
    });
    return turns.concat(
      quietFolds.map(({ eventIds, count, lastTs }) => ({
        hiddenIds: eventIds,
        count,
        quiet: { lastTs },
      })),
      activityPlan.activityFolds.map(({ eventIds, count, prCount, lastTs }) => ({
        hiddenIds: eventIds,
        count,
        activity: { prCount, lastTs },
      }))
    );
  }, [
    config,
    events,
    getContent,
    isQuietMarker,
    isSkipped,
    lastTurnBusy,
    pendingApprovalIds,
    pinnedIds,
    quietFolds,
    activityPlan,
    room,
    scheduled,
    threadId,
    timelineSet,
    trustVersion,
    viewerId,
  ]);
  // The break follows its first row; surviving members carry the reader's choice across prepends.
  const [openEventIds, setOpenEventIds] = useState<ReadonlySet<string>>(
    () => readingMemory?.recalledTurnEventIds ?? new Set()
  );
  useLayoutEffect(() => {
    if (!readingMemory) return;
    readingMemory.recalledTurnEventIds = undefined;
    readingMemory.openTurnEventIds = openEventIds;
  }, [openEventIds, readingMemory]);
  const view = useMemo(
    () => viewThreadTurnFolds(folds, (fold) => isFoldOpen(fold.hiddenIds, openEventIds)),
    [folds, openEventIds]
  );
  const toggle = useCallback((fold: ThreadTurnFold) => {
    setOpenEventIds((ids) => toggleFoldIds(fold.hiddenIds, ids));
  }, []);
  const openForEvent = useCallback(
    (eventId: string) => {
      const fold = folds.find(({ hiddenIds }) => hiddenIds.includes(eventId));
      if (!fold) return;
      setOpenEventIds((ids) =>
        isFoldOpen(fold.hiddenIds, ids) ? ids : new Set([...ids, ...fold.hiddenIds])
      );
    },
    [folds]
  );
  // Reuse the jump token, not a sticky pin: clicking a target again opens it, but it can reclose.
  const lastReveal = useRef<typeof revealTarget>(undefined);
  useLayoutEffect(() => {
    const id = revealTarget?.eventId;
    if (!id || revealTarget === lastReveal.current) return;
    if (
      !folds.some(
        (fold) => (fold.scheduled || fold.quiet || fold.activity) && fold.hiddenIds.includes(id)
      )
    )
      return;
    lastReveal.current = revealTarget;
    openForEvent(id);
  }, [folds, openForEvent, revealTarget]);
  return { view, toggle, openForEvent, foldIntent: openEventIds };
};
