import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { readAgentNotice } from '../../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { getEditedEvent, getEventReactions, getLatestMessageContent } from '../../matrix/room';
import { getRoomPinnedEventIds } from '../threads/threadPinning';
import { getKnownThreadReplyCount, getVisibleThreadMessageCount } from '../threads/threadUtils';
import type { ThreadRecord } from '../threads/types';
import { planCompleteAttachmentSends } from './completeAttachmentSends';

export type RelatedAttachmentContext = {
  keys: readonly string[];
  forksByThread?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  /** The room rows can reuse counts already resolved for their thread badges. */
  threadRecords?: ReadonlyMap<string, ThreadRecord>;
  keepIgnoredFilesStandalone?: boolean;
};

export const memberTimelineSet = (room: Room, event: MatrixEvent, fallback: EventTimelineSet) => {
  const root = event.threadRootId;
  return root && root !== event.getId()
    ? (room.getThread(root)?.timelineSet ?? fallback)
    : room.getUnfilteredTimelineSet();
};

export const hasAttachmentSendRowOwner = (
  room: Room,
  event: MatrixEvent,
  timelineSet: EventTimelineSet,
  resolvedReplyCount?: number
): boolean => {
  const id = event.getId()!;
  const memberSet = memberTimelineSet(room, event, timelineSet);
  const replyCount =
    resolvedReplyCount ??
    getVisibleThreadMessageCount(room.getThread(id), getKnownThreadReplyCount(event));
  return (
    replyCount > 0 ||
    !!getEventReactions(timelineSet, id)?.getRelations().length ||
    (memberSet !== timelineSet && !!getEventReactions(memberSet, id)?.getRelations().length)
  );
};

const isOrdinaryText = (room: Room, event: MatrixEvent, content: Record<string, unknown>) => {
  return (
    !getThreadSummaryInfo(content) &&
    // A control acknowledgment is not an ordinary text message.
    ![event.getOriginalContent(), content].some((version) =>
      Object.hasOwn(version, 'io.mindroom.model_selection_result')
    ) &&
    !isSilentScheduledEvent(event, room) &&
    !isFoldedSecretRequestEvent(event, room.myUserId, room) &&
    !(
      isTrustedMindroomAgent(event.getSender(), room.myUserId, room) &&
      readAgentNotice(content, event.getTs())
    )
  );
};

/** Persistent presentation from loaded events only. Window placement and reveal are view concerns. */
export const projectAttachmentSends = (
  room: Room,
  events: readonly MatrixEvent[],
  related?: RelatedAttachmentContext,
  timelineSet?: EventTimelineSet,
  resolveContent = (event: MatrixEvent, set?: EventTimelineSet) =>
    getLatestMessageContent(event, getEditedEvent(event.getId()!, event, set))
) => {
  const roomSet = related?.keys.length ? room.getUnfilteredTimelineSet() : undefined;
  const content = (event: MatrixEvent) => {
    const set = roomSet ? memberTimelineSet(room, event, roomSet) : timelineSet;
    return resolveContent(event, set);
  };
  const planned = planCompleteAttachmentSends(events, {
    getContent: content,
    isAvailable: (event) => !isKnownRedactedEventId(room, event.getId()!),
    relatedContentKeys: related?.keys,
  });
  const originalTextByFile = new Map<string, MatrixEvent>();
  let pins: Set<string> | undefined;
  const sends = planned.flatMap((send) => {
    const { anchor, caption, members } = send;
    // Native numbered slots keep their existing count semantics.
    if (anchor !== caption) return [send];
    if (!roomSet || !isOrdinaryText(room, anchor, content(anchor))) return [];
    pins ??= new Set(getRoomPinnedEventIds(room));
    const grouped = [anchor];
    for (const file of members.slice(1)) {
      const id = file.getId()!;
      const status = related?.threadRecords?.get(id)?.status;
      if (
        pins.has(id) ||
        related?.forksByThread?.get(file.threadRootId ?? id)?.has(id) ||
        (related?.keepIgnoredFilesStandalone && status?.isIgnored) ||
        hasAttachmentSendRowOwner(room, file, roomSet, status?.replyCount) ||
        isSilentScheduledEvent(file, room)
      )
        continue;
      grouped.push(file);
      originalTextByFile.set(id, anchor);
    }
    return grouped.length > 1 ? [{ ...send, members: grouped }] : [];
  });
  return { sends, originalTextByFile };
};

/** The replies that belong to another row, plus the root's own folded upload parts. */
export const getFoldedAttachmentReplies = (
  { sends, originalTextByFile }: ReturnType<typeof projectAttachmentSends>,
  rootId: string,
  fallbackRootCaptionId?: string
) => {
  const foldedReplyIds = new Set(originalTextByFile.keys());
  let rootCaptionId = fallbackRootCaptionId;
  let rootMemberIds: Set<string> | undefined;
  for (const send of sends) {
    if (send.anchor === send.caption) continue;
    const children = send.members.slice(1).map((event) => event.getId()!);
    for (const id of children) foldedReplyIds.add(id);
    if (send.anchor.getId() === rootId) {
      rootCaptionId = send.caption?.getId();
      rootMemberIds = new Set(children);
    }
  }
  return { foldedReplyIds, rootCaptionId, rootMemberIds };
};
