import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import type { EventTimelineSet, MatrixEvent } from 'matrix-js-sdk';
import { shouldRenderUnreadDividerAt } from '../../event-store/timeline/timelineScrollUtils';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import { inSameDay } from '../../lib/time';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { parseWorkflowRunCard } from '../../matrix/protocol/workflowRunContent';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { workflowRunPanelAtom } from '../../navigation/workflowPanel';
import {
  getWorkflowRunStore,
  selectWorkflowRun,
  type WorkflowCardRecord,
  type WorkflowRunEntry,
} from '../live/workflowRunStore';
import {
  isFinishedWorkflowStatus,
  workflowRunCardUpdatedAt,
  type FinishedWorkflowStatus,
  type WorkflowRunShelfSummary,
} from './workflowRunLabels';

type Candidate = { event: MatrixEvent; eventId: string; record: WorkflowCardRecord };
type ShelfMember = Candidate & { status: FinishedWorkflowStatus };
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
  pinnedIds?: ReadonlySet<string>;
  forkPrefixEventIds?: ReadonlySet<string>;
  forkStartId?: string;
  forksByPoint?: { has: (id: string) => boolean };
  shownForkPoint?: string;
  hasThreadReplies?: (eventId: string) => boolean;
  latestAtTop?: boolean;
  readUptoAbsoluteIndex?: number;
  getAbsoluteIndex?: (index: number) => number | undefined;
};

type GetLive = (run: string) => WorkflowRunEntry | undefined;
const noLive: GetLive = () => undefined;

// Resolve the SDK's mutable edit relations only when the rows change, not on every live frame.
const collectCandidates = (rows: ShelfRows): Candidate[][] => {
  const segments: Candidate[][] = [];
  let segment: Candidate[] = [];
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
    if (event.isRedacted() || isRowlessTimelineEvent(event) || rows.isHidden(event)) return;
    const absoluteIndex = rows.getAbsoluteIndex?.(index);
    if (
      !rows.latestAtTop &&
      shouldRenderUnreadDividerAt({
        readUptoAbsoluteIndex: rows.readUptoAbsoluteIndex,
        eventAbsoluteIndex: absoluteIndex,
        prevRenderedEventAbsoluteIndex: lastAbsoluteIndex,
      })
    )
      flush();
    lastAbsoluteIndex = absoluteIndex ?? lastAbsoluteIndex;

    const sender = event.getSender();
    const prefix = rows.forkPrefixEventIds?.has(eventId);
    if (
      forkBoundary ||
      rows.pinnedIds?.has(eventId) ||
      rows.hasThreadReplies?.(eventId) ||
      // A cross-room prefix uses a different room's workflow store subscription.
      (prefix && event.getRoomId() !== rows.roomId) ||
      event.getType() !== 'm.room.message' ||
      !sender ||
      !isMindroomAgentUserIdForViewer(sender, rows.viewerId)
    ) {
      flush();
      return;
    }
    const edit = getEditedEvent(eventId, event, rows.timelineSetFor(event));
    const card = parseWorkflowRunCard(getLatestMessageContent(event, edit));
    if (!card) {
      flush();
      return;
    }
    const previous = segment.at(-1);
    if (
      previous &&
      (previous.record.sender !== sender ||
        !inSameDay(previous.event.getTs(), event.getTs()) ||
        rows.forkPrefixEventIds?.has(previous.eventId) !== prefix)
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

const effectiveRun = ({ record }: Candidate, getLive: GetLive) =>
  selectWorkflowRun(getLive(record.card.run), record)!;

const groupFinishedRuns = (
  segments: readonly Candidate[][],
  getLive: GetLive
): WorkflowRunShelfPlan => {
  const hiddenEventIds = new Set<string>();
  const byAnchor = new Map<string, WorkflowRunShelfGroup>();
  for (const segment of segments) {
    let members: ShelfMember[] = [];
    let counts: WorkflowRunShelfSummary['counts'] = {
      completed: 0,
      failed: 0,
      interrupted: 0,
      cancelled: 0,
    };
    let completedSteps = 0;
    let costUsd: number | undefined;
    let costUnknown = false;
    const flush = () => {
      const [anchor, second, ...rest] = members;
      if (anchor && second) {
        const status = counts.failed
          ? 'failed'
          : counts.interrupted
            ? 'interrupted'
            : counts.cancelled
              ? 'cancelled'
              : 'completed';
        byAnchor.set(anchor.eventId, {
          members: [anchor, second, ...rest],
          summary: { status, counts, completedSteps, costUsd, costUnknown },
        });
        members.slice(1).forEach(({ eventId }) => hiddenEventIds.add(eventId));
      }
      members = [];
      counts = { completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
      completedSteps = 0;
      costUsd = undefined;
      costUnknown = false;
    };
    for (const candidate of segment) {
      const { status, counts: runCounts, usage } = effectiveRun(candidate, getLive);
      if (!isFinishedWorkflowStatus(status)) {
        flush();
        continue;
      }
      members.push({ ...candidate, status });
      counts[status] += 1;
      completedSteps += runCounts.completed;
      if (usage.costUsd !== undefined) costUsd = (costUsd ?? 0) + usage.costUsd;
      if (usage.costUsd === undefined || usage.costUnknown) costUnknown = true;
    }
    flush();
  }
  return byAnchor.size ? { hiddenEventIds, byAnchor } : NO_SHELVES;
};

/** Pure row projection: never registers cards with the live store. */
export const planWorkflowRunShelves = (rows: ShelfRows, getLive: GetLive = noLive) =>
  groupFinishedRuns(collectCandidates(rows), getLive);

export const useWorkflowRunShelfPlan = (rows: ShelfRows, enabled = true): WorkflowRunShelfPlan => {
  const store = getWorkflowRunStore(useMatrixClient());
  const { roomId } = rows;
  const segments = useMemo(() => (enabled ? collectCandidates(rows) : []), [enabled, rows]);
  const hasRuns = segments.length > 0;
  const subscribe = useCallback(
    (listener: () => void) => (hasRuns ? store.subscribe(roomId, listener) : () => {}),
    [hasRuns, roomId, store]
  );
  const getLive = useCallback((run: string) => store.get(roomId, run), [roomId, store]);
  const getSnapshot = useCallback(
    () =>
      segments
        .map((segment) =>
          segment
            .map((candidate) => {
              const { run, status, attempt, endedAt, counts, usage } = effectiveRun(
                candidate,
                getLive
              );
              return isFinishedWorkflowStatus(status)
                ? `${run}:${status}:${attempt}:${endedAt}:${counts.completed}:${usage.costUsd}:${!!usage.costUnknown}`
                : `${run}:${status}:${attempt}:${endedAt}`;
            })
            .join('|')
        )
        .join('|'),
    [getLive, segments]
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const plan = useMemo(() => {
    void snapshot;
    return groupFinishedRuns(segments, getLive);
  }, [getLive, segments, snapshot]);

  // A durable edit can move a live card into a closed shelf before the card publishes it.
  // Only forward the record in use by the open Graph panel, not every shelved card.
  const panel = useAtomValue(workflowRunPanelAtom);
  const inspected = useMemo(() => {
    if (panel?.roomId !== roomId) return undefined;
    for (const { members } of plan.byAnchor.values()) {
      const member = members.find(({ record }) => record.card.run === panel.run);
      if (member) return member.record;
    }
    return undefined;
  }, [panel, plan, roomId]);
  const panelThreadId = panel?.threadId;
  useEffect(() => {
    if (!inspected) return;
    const { sender, card, receivedAt, threadId } = inspected;
    // The receipt supplies the active thread even when the root event itself has no thread ID.
    store.showCard(
      roomId,
      sender,
      card,
      receivedAt,
      panelThreadId === undefined ? threadId : panelThreadId
    );
  }, [inspected, panelThreadId, roomId, store]);
  return plan;
};
