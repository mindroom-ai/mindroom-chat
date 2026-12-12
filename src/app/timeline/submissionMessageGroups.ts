import { useLayoutEffect, useMemo, useRef } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  mergeSubmissionEvidence,
  planSubmissions,
  type SubmissionGroup,
} from '../event-store/threads/submissionGroups';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isAwaitingDecryption } from '../matrix/decryptionWaits';
import type { PasteAttachmentPlan } from '../messages/pasteAttachments';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { pickRenderer } from '../plugins/messageRenderers';

export type SubmissionMessageGroup = SubmissionGroup & {
  inlineFileIds: ReadonlySet<string>;
  contentKey: string;
};

export type SubmissionMessageGroups = {
  byAnchor: ReadonlyMap<string, SubmissionMessageGroup>;
  anchorByMember: ReadonlyMap<string, string>;
  hiddenEventIds: ReadonlySet<string>;
};

export const EMPTY_SUBMISSION_GROUPS: SubmissionMessageGroups = {
  byAnchor: new Map(),
  anchorByMember: new Map(),
  hiddenEventIds: new Set(),
};

type SubmissionEvidence = {
  events: readonly MatrixEvent[];
  externalIds?: ReadonlySet<string | undefined>;
};

export const projectSubmissionEvidence = (
  placed: readonly MatrixEvent[],
  detached: readonly MatrixEvent[],
  detachedBefore?: Parameters<typeof mergeSubmissionEvidence>[2]
): SubmissionEvidence => ({
  events: mergeSubmissionEvidence(placed, detached, detachedBefore),
  externalIds: detached.length ? new Set(detached.map((event) => event.getId())) : undefined,
});

type PlanInput = SubmissionEvidence & {
  windowEvents?: readonly MatrixEvent[];
  transportEvents?: readonly MatrixEvent[];
  pasteAttachments: PasteAttachmentPlan;
  segment?: Parameters<typeof planSubmissions>[1];
  unavailable: (event: MatrixEvent) => boolean;
  ownsThread?: (event: MatrixEvent) => boolean;
};

export const planSubmissionMessageGroups = ({
  events,
  transportEvents = events,
  windowEvents,
  externalIds,
  pasteAttachments,
  segment,
  unavailable,
  ownsThread,
}: PlanInput): SubmissionMessageGroups => {
  const groups = planSubmissions(transportEvents, segment);
  if (!groups.length) return EMPTY_SUBMISSION_GROUPS;
  const windowIds = windowEvents && new Set(windowEvents.map((event) => event.getId()));
  const byAnchor = new Map<string, SubmissionMessageGroup>();
  const anchorByMember = new Map<string, string>();
  const hiddenEventIds = new Set<string>();
  for (const group of groups) {
    const id = group.anchor.getId()!;
    if (!(windowIds?.has(id) ?? true) || unavailable(group.anchor)) continue;
    const shown = (event: MatrixEvent) => {
      const memberId = event.getId()!;
      return (
        (!windowIds || windowIds.has(memberId) || externalIds?.has(memberId)) &&
        !unavailable(event) &&
        (event === group.anchor || !ownsThread?.(event))
      );
    };
    const caption = group.caption && shown(group.caption) ? group.caption : undefined;
    const captionId = caption?.getId() ?? '';
    const inlineFileIds = new Set(
      [...(pasteAttachments.byCaption.get(captionId)?.values() ?? [])].map(({ event }) =>
        event.getId()!
      )
    );
    const members = group.members.filter((event) => {
      const memberId = event.getId()!;
      return (
        shown(event) &&
        (!pasteAttachments.hiddenEventIds.has(memberId) || inlineFileIds.has(memberId))
      );
    });
    if (members.length < 2 || !members.includes(group.anchor)) continue;
    const attachments = group.attachments.filter((event) => members.includes(event));
    byAnchor.set(id, {
      ...group,
      caption,
      members,
      attachments,
      inlineFileIds,
      contentKey: JSON.stringify([members.map((event) => event.getId()), [...inlineFileIds]]),
    });
    for (const member of members) {
      const memberId = member.getId()!;
      anchorByMember.set(memberId, id);
      if (memberId !== id) hiddenEventIds.add(memberId);
    }
  }
  return byAnchor.size ? { byAnchor, anchorByMember, hiddenEventIds } : EMPTY_SUBMISSION_GROUPS;
};

export const useSubmissionMessageGroups = (
  input: PlanInput & {
    getContent: (event: MatrixEvent) => Record<string, unknown>;
    viewerId?: string;
    revision: unknown;
  }
) => {
  const config = usePluginClientConfig();
  const trustVersion = useAgentTrustVersion();
  return useMemo(() => {
    void trustVersion;
    return planSubmissionMessageGroups({
      ...input,
      unavailable: (event) =>
        input.unavailable(event) ||
        isAwaitingDecryption(event) ||
        !!pickRenderer(
          config,
          {
            eventId: event.getId(),
            roomId: event.getRoomId(),
            sender: event.getSender() ?? '',
            type: event.getType(),
            content: input.getContent(event),
          },
          input.viewerId
        ),
    });
  }, [config, input, trustVersion]);
};

export const useSubmissionAnchorMeasurements = (
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  events: readonly MatrixEvent[],
  plan: SubmissionMessageGroups,
  estimate: (index: number) => number,
  leadingOffset: number
) => {
  const previous = useRef(EMPTY_SUBMISSION_GROUPS);
  const estimateRef = useRef(estimate);
  estimateRef.current = estimate;
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = plan;
    if (before === plan || (!before.byAnchor.size && !plan.byAnchor.size)) return;
    events.forEach((event, index) => {
      const id = event.getId() ?? '';
      if (
        before.hiddenEventIds.has(id) === plan.hiddenEventIds.has(id) &&
        before.byAnchor.get(id)?.contentKey === plan.byAnchor.get(id)?.contentKey
      )
        return;
      if (virtualizer.elementsCache.get(id)?.isConnected) return;
      virtualizer.resizeItem(index + leadingOffset, estimateRef.current(index + leadingOffset));
    });
  }, [events, leadingOffset, plan, virtualizer]);
};

export const estimateSubmissionExtraHeight = (group?: SubmissionMessageGroup) =>
  group
    ? (group.caption ? 42 : 0) +
      Math.max(0, group.attachments.length - 1 - group.inlineFileIds.size) * 96
    : 0;

export const submissionSlideMembers = (plan: SubmissionMessageGroups) => (event: MatrixEvent) => {
  const id = event.getId() ?? '';
  return plan.byAnchor.get(id)?.attachments ?? (plan.hiddenEventIds.has(id) ? [] : undefined);
};

export const editableSubmissionCaptions = (
  plan: SubmissionMessageGroups,
  readOnlyIds?: ReadonlySet<string>
) =>
  [...plan.byAnchor.values()].flatMap(({ caption }) =>
    caption && !readOnlyIds?.has(caption.getId()!) ? [caption] : []
  );

/** Edits and annotations follow the member's own timeline in either projection. */
export const submissionMemberTimeline = (
  room: Room,
  event: MatrixEvent,
  fallback: EventTimelineSet,
  threadId?: string
) => {
  if (threadId) {
    return !event.threadRootId && event.getId() !== threadId
      ? room.getUnfilteredTimelineSet()
      : fallback;
  }
  return (
    (event.threadRootId ? room.getThread(event.threadRootId)?.timelineSet : undefined) ?? fallback
  );
};
