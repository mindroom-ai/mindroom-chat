import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';

/** Only live-linked SDK history can guard the shortcut against an earlier typed answer. */
export function getLinkedQuestionSource(room: Room, source: MatrixEvent, eventId: string) {
  const relation = source.getRelation();
  const threadId = relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
  // A root can get a numeric answer in the room or in its own thread, regardless of the pane.
  const answerThreadId = threadId ?? eventId;
  const roomSet = threadId ? undefined : room.getUnfilteredTimelineSet();
  const threadSet = room.getThread(answerThreadId)?.getUnfilteredTimelineSet();
  const sets = [roomSet, threadSet].filter((set) => set !== undefined);
  const linked = sets.some((set) => {
    const timeline = set.getTimelineForEvent(eventId);
    return !!timeline && set.isTimelineInLiveChain(timeline);
  });
  return linked ? { answerThreadId, sets } : undefined;
}
