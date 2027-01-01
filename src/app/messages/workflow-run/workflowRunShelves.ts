import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import type { EventTimelineSet, MatrixEvent } from 'matrix-js-sdk';
import { forkPrefixThreadId } from '../../event-store/threads/threadFork';
import { shouldRenderUnreadDividerAt } from '../../event-store/timeline/timelineScrollUtils';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import { inSameDay } from '../../lib/time';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MICROS_PER_USD, readReplyPhase } from '../../matrix/protocol/aiRun';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { parseWorkflowRunCard } from '../../matrix/protocol/workflowRunContent';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { conversationRoomId, conversationPanelsAtom } from '../../navigation/conversationPanels';
import { pickRenderer, type PluginEvent } from '../../plugins/messageRenderers';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import {
  getWorkflowRunStore,
  selectWorkflowRun,
  type WorkflowCardRecord,
  type WorkflowRunEntry,
  type WorkflowRunView,
} from '../live/workflowRunStore';
import { withWarmupActivity } from '../live/useLiveReplyContent';
import {
  isFinishedWorkflowStatus,
  workflowRunCardUpdatedAt,
  workflowRunFailedSteps,
  type FinishedWorkflowStatus,
  type WorkflowRunShelfSummary,
} from './workflowRunLabels';

export type WorkflowCandidate = { event: MatrixEvent; eventId: string; record: WorkflowCardRecord };
type ShelfMember = WorkflowCandidate & { status: FinishedWorkflowStatus };
export type WorkflowRunShelfGroup = {
  members: readonly [ShelfMember, ShelfMember, ...ShelfMember[]];
  summary: WorkflowRunShelfSummary;
};
export type WorkflowRunShelfPlan = {
  hiddenEventIds: ReadonlySet<string>;
  byAnchor: ReadonlyMap<string, WorkflowRunShelfGroup>;
};
const NO_SHELVES: WorkflowRunShelfPlan = { hiddenEventIds: new Set(), byAnchor: new Map() };

type ShelfRows = {
  roomId: string;
  events: readonly MatrixEvent[];
  viewerId?: string;
  timelineSetFor: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  isHidden: (event: MatrixEvent) => boolean;
  isGroupingBoundary?: (event: MatrixEvent) => boolean;
  splitGroupBefore?: (previousId: string, id: string) => boolean;
  pinnedIds?: ReadonlySet<string>;
  findResultId?: string;
  forkPrefixEventIds?: ReadonlySet<string>;
  forkStartId?: string;
  forksByPoint?: { has: (id: string) => boolean };
  shownForkPoint?: string;
  hasThreadReplies?: (eventId: string) => boolean;
  readUptoAbsoluteIndex?: number;
  getAbsoluteIndex?: (index: number) => number | undefined;
};

type GetLive = (run: string) => WorkflowRunEntry | undefined;

// Resolve the SDK's mutable edit relations only when the rows change, not on every live frame.
const collectCandidates = (
  rows: ShelfRows,
  hasPluginRenderer?: (event: PluginEvent) => boolean
): WorkflowCandidate[][] => {
  const segments: WorkflowCandidate[][] = [];
  let segment: WorkflowCandidate[] = [];
  let lastAbsoluteIndex: number | undefined;
  const flush = () => {
    if (segment.length) segments.push(segment);
    segment = [];
  };
  rows.events.forEach((event, index) => {
    const eventId = event.getId();
    if (!eventId) return;
    const forkBoundary =
      eventId === rows.forkStartId ||
      eventId === rows.shownForkPoint ||
      rows.forksByPoint?.has(eventId);
    if (forkBoundary) flush();
    if (isRowlessTimelineEvent(event) || rows.isHidden(event)) return;
    const absoluteIndex = rows.getAbsoluteIndex?.(index);
    if (
      shouldRenderUnreadDividerAt({
        readUptoAbsoluteIndex: rows.readUptoAbsoluteIndex,
        eventAbsoluteIndex: absoluteIndex,
        prevRenderedEventAbsoluteIndex: lastAbsoluteIndex,
      })
    )
      flush();
    lastAbsoluteIndex = absoluteIndex ?? lastAbsoluteIndex;

    const sender = event.getSender();
    const prefixThreadId = forkPrefixThreadId(event, eventId, rows.forkPrefixEventIds);
    if (
      event.isRedacted() ||
      forkBoundary ||
      rows.isGroupingBoundary?.(event) ||
      rows.pinnedIds?.has(eventId) ||
      eventId === rows.findResultId ||
      rows.hasThreadReplies?.(eventId) ||
      // A cross-room prefix uses a different room's workflow store subscription.
      (prefixThreadId !== undefined && event.getRoomId() !== rows.roomId) ||
      event.getType() !== 'm.room.message' ||
      !sender ||
      !isTrustedMindroomAgent(sender, rows.viewerId, event.getRoomId())
    ) {
      flush();
      return;
    }
    const edit = getEditedEvent(eventId, event, rows.timelineSetFor(event));
    const content = getLatestMessageContent(event, edit);
    const card = parseWorkflowRunCard(content);
    if (
      !card ||
      // Streaming replies have a different, changing body for renderer matching.
      readReplyPhase(content) === 'live' ||
      hasPluginRenderer?.({
        eventId,
        roomId: rows.roomId,
        type: event.getType(),
        sender,
        content: withWarmupActivity(content),
      })
    ) {
      flush();
      return;
    }
    const previous = segment.at(-1);
    if (
      previous &&
      (rows.splitGroupBefore?.(previous.eventId, eventId) ||
        previous.record.sender !== sender ||
        !inSameDay(previous.event.getTs(), event.getTs()) ||
        forkPrefixThreadId(previous.event, previous.eventId, rows.forkPrefixEventIds) !==
          prefixThreadId)
    )
      flush();
    segment.push({
      event,
      eventId,
      record: {
        sender,
        card,
        receivedAt: workflowRunCardUpdatedAt(event, edit) ?? 0,
        threadId: event.threadRootId ?? null,
      },
    });
  });
  flush();
  return segments;
};

const effectiveRun = ({ record }: WorkflowCandidate, getLive?: GetLive) =>
  selectWorkflowRun(getLive?.(record.card.run), record)!;

const isRoutineCompletion = ({ status, counts, error }: WorkflowRunView) =>
  status === 'completed' &&
  !workflowRunFailedSteps(counts) &&
  !counts.running &&
  !counts.waiting &&
  !error;

export const groupWorkflowRunShelves = (
  segments: readonly WorkflowCandidate[][],
  getLive?: GetLive,
  excludedEventIds?: ReadonlySet<string>
): WorkflowRunShelfPlan => {
  const hiddenEventIds = new Set<string>();
  const byAnchor = new Map<string, WorkflowRunShelfGroup>();
  for (const segment of segments) {
    let finished: { member: ShelfMember; run: WorkflowRunView }[] = [];
    const flush = () => {
      const [anchor, second, ...rest] = finished.map(({ member }) => member);
      if (!anchor || !second) {
        finished = [];
        return;
      }
      const counts = { completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
      let completedSteps = 0;
      let costMicros: number | undefined;
      let costUnknown = false;
      for (const { member, run } of finished) {
        counts[member.status] += 1;
        completedSteps += run.counts.completed;
        if (run.usage.costUsd !== undefined) {
          const micros = run.usage.costUsd * MICROS_PER_USD;
          const rounded = Math.round(micros);
          // Keep wire-format costs exact without rounding a finer-grained live cost up.
          costMicros =
            (costMicros ?? 0) + (rounded / MICROS_PER_USD === run.usage.costUsd ? rounded : micros);
        }
        if (run.usage.costUsd === undefined || run.usage.costUnknown) costUnknown = true;
      }
      const status =
        (['failed', 'interrupted', 'cancelled'] as const).find((status) => counts[status] > 0) ??
        'completed';
      byAnchor.set(anchor.eventId, {
        members: [anchor, second, ...rest],
        summary: {
          status,
          counts,
          completedSteps,
          costUsd: costMicros === undefined ? undefined : costMicros / MICROS_PER_USD,
          costUnknown,
        },
      });
      [second, ...rest].forEach(({ eventId }) => hiddenEventIds.add(eventId));
      finished = [];
    };
    for (const candidate of segment) {
      if (excludedEventIds?.has(candidate.eventId)) {
        flush();
        continue;
      }
      const run = effectiveRun(candidate, getLive);
      if (!isFinishedWorkflowStatus(run.status)) {
        flush();
        continue;
      }
      finished.push({ member: { ...candidate, status: run.status }, run });
    }
    flush();
  }
  return byAnchor.size ? { hiddenEventIds, byAnchor } : NO_SHELVES;
};

/** Pure row projection: never registers cards with the live store. */
export const planWorkflowRunShelves = (rows: ShelfRows) =>
  groupWorkflowRunShelves(collectCandidates(rows));

export const useWorkflowRunLookup = (rows: ShelfRows, enabled = true, includeCompleted = true) => {
  const mx = useMatrixClient();
  const store = getWorkflowRunStore(mx);
  const { roomId, viewerId } = rows;
  const trustVersion = useAgentTrustVersion();
  const pluginConfig = usePluginClientConfig();
  const segments = useMemo(() => {
    void trustVersion;
    return enabled
      ? collectCandidates(rows, (event) => !!pickRenderer(pluginConfig, event, viewerId))
      : [];
  }, [enabled, pluginConfig, rows, trustVersion, viewerId]);
  const hasRuns = segments.length > 0;
  const subscribe = useCallback(
    (listener: () => void) => (hasRuns ? store.subscribe(roomId, listener) : () => {}),
    [hasRuns, roomId, store]
  );
  const getLive = useCallback(
    (run: string) => {
      void trustVersion;
      const room = mx.getRoom(roomId);
      return store.getView(roomId, run, (sender) => isTrustedMindroomAgent(sender, viewerId, room))
        ?.live;
    },
    [mx, roomId, store, trustVersion, viewerId]
  );
  const getSnapshot = useCallback(
    () =>
      segments
        .flatMap((segment) =>
          segment.map((candidate) => {
            const view = effectiveRun(candidate, getLive);
            const { run, status, attempt, endedAt, counts, usage } = view;
            return isFinishedWorkflowStatus(status)
              ? `${run}:${status}:${attempt}:${endedAt}:${counts.completed}:${includeCompleted && isRoutineCompletion(view)}:${usage.costUsd}:${usage.costUnknown}`
              : `${run}:${status}:${attempt}:${endedAt}`;
          })
        )
        .join('|'),
    [getLive, includeCompleted, segments]
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const completedById = useMemo(() => {
    void snapshot;
    const completed = new Map<string, WorkflowCandidate>();
    if (!includeCompleted) return completed;
    for (const candidate of segments.flat()) {
      if (isRoutineCompletion(effectiveRun(candidate, getLive)))
        completed.set(candidate.eventId, candidate);
    }
    return completed;
  }, [getLive, includeCompleted, segments, snapshot]);
  return { segments, getLive, completedById, snapshot };
};

export const useForwardOpenWorkflowCards = (
  roomId: string,
  records: readonly WorkflowCardRecord[]
) => {
  const store = getWorkflowRunStore(useMatrixClient());

  // A durable edit can move a live card into a closed shelf before the card publishes it.
  // Only forward records used by open Graph panels, which can belong to several conversations.
  const panels = useAtomValue(conversationPanelsAtom);
  useEffect(() => {
    const threads = new Map(
      Object.entries(panels).flatMap(([key, panel]) =>
        conversationRoomId(key) === roomId && panel?.kind === 'workflow'
          ? [[panel.run, panel.threadId] as const]
          : []
      )
    );
    for (const { sender, card, receivedAt } of records) {
      const threadId = threads.get(card.run);
      if (threadId !== undefined) store.showCard(roomId, sender, card, receivedAt, threadId);
    }
  }, [panels, records, roomId, store]);
};

export const shelfWorkflowRecords = (plan: WorkflowRunShelfPlan) =>
  [...plan.byAnchor.values()].flatMap(({ members }) => members.map(({ record }) => record));

export const useWorkflowRunShelfPlan = (rows: ShelfRows, enabled = true): WorkflowRunShelfPlan => {
  const { segments, getLive, snapshot } = useWorkflowRunLookup(rows, enabled, false);
  const plan = useMemo(() => {
    void snapshot;
    return groupWorkflowRunShelves(segments, getLive);
  }, [getLive, segments, snapshot]);
  useForwardOpenWorkflowCards(
    rows.roomId,
    useMemo(() => shelfWorkflowRecords(plan), [plan])
  );
  return plan;
};
