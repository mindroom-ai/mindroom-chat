import {
  EventType,
  M_POLL_END,
  M_POLL_RESPONSE,
  RelationType,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isEventOrderedAfter, isSameSenderEditEvent } from '../../matrix/editEvent';
import { collectMessageEdits, getLatestMessageContent, isReadableEdit } from '../../matrix/room';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import {
  isPollEndEventType,
  isPollResponseEventType,
  parsePollResponseContent,
  parsePollStartContent,
} from './pollProtocol';
import type { ParsedPollStart, PollResults } from './pollTypes';

export const isConfirmedPollEvent = (event: MatrixEvent, room: Room): boolean => {
  const id = event.getId();
  return (
    !!id?.startsWith('$') &&
    event.getRoomId() === room.roomId &&
    !event.isState() &&
    event.status === null &&
    !event.isRedacted() &&
    !isKnownRedactedEventId(room, id)
  );
};

export const referencesPoll = (event: MatrixEvent, pollId: string) => {
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Reference && relation.event_id === pollId;
};

export const replacesPollStart = (event: MatrixEvent, pollId: string) => {
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Replace && relation.event_id === pollId;
};

export const isUnreadablePollEvent = (event: MatrixEvent) =>
  event.isDecryptionFailure() || (event.isEncrypted() && event.getType() === 'm.room.encrypted');

export const collectPollStartEdits = (root: MatrixEvent, room: Room, pollId: string) => [
  ...collectMessageEdits(pollId, root, room, getSyncedEdit(pollId)),
  ...(room.relations
    .getChildEventsForEvent(pollId, RelationType.Replace, EventType.RoomMessageEncrypted)
    ?.getRelations() ?? []),
];

const mayClose = (rootEvent: MatrixEvent, room: Room, userId: string) =>
  rootEvent.getSender() === userId || room.currentState.maySendRedactionForEvent(rootEvent, userId);

export const derivePollResults = ({
  parsedStart,
  rootEvent,
  room,
  candidateEvents,
  viewerId,
  optimisticVote,
  optimisticEnd,
}: {
  parsedStart: ParsedPollStart;
  rootEvent: MatrixEvent;
  room: Room;
  candidateEvents: Iterable<MatrixEvent>;
  viewerId: string | undefined;
  optimisticVote?: { sender: string; answers: string[] } | undefined;
  optimisticEnd?: boolean | undefined;
}): PollResults => {
  const pollId = rootEvent.getId();
  const responses: MatrixEvent[] = [];
  const undecryptable = new Set<string | undefined>();
  const decrypted = new Set<string | undefined>();
  let end: MatrixEvent | undefined;
  let readableStart = rootEvent;
  let unreadableStartEdit: MatrixEvent | undefined;
  const considerStartEdit = (edit: MatrixEvent) => {
    if (
      !pollId ||
      !replacesPollStart(edit, pollId) ||
      !isSameSenderEditEvent(rootEvent, edit) ||
      !isConfirmedPollEvent(edit, room) ||
      !isEventOrderedAfter(edit, readableStart)
    )
      return;
    if (isUnreadablePollEvent(edit)) {
      if (!unreadableStartEdit || isEventOrderedAfter(edit, unreadableStartEdit))
        unreadableStartEdit = edit;
    } else if (isReadableEdit(edit)) readableStart = edit;
  };
  // Also check before the observer subscribes, so a known unreadable edit never flashes results.
  if (pollId) collectPollStartEdits(rootEvent, room, pollId).forEach(considerStartEdit);
  for (const event of candidateEvents) {
    if (!pollId) continue;
    if (!referencesPoll(event, pollId)) {
      considerStartEdit(event);
      continue;
    }
    if (!isConfirmedPollEvent(event, room)) continue;
    if (event.isDecryptionFailure()) {
      undecryptable.add(event.getId());
      continue;
    }
    if (event.isEncrypted() && event.getType() === 'm.room.encrypted') continue;
    decrypted.add(event.getId());
    const sender = event.getSender();
    if (!sender) continue;
    if (isPollResponseEventType(event.getType())) responses.push(event);
    if (
      isPollEndEventType(event.getType()) &&
      mayClose(rootEvent, room, sender) &&
      (!end || isEventOrderedAfter(end, event))
    )
      end = event;
  }
  decrypted.forEach((id) => undecryptable.delete(id));

  const newest = new Map<string, MatrixEvent>();
  for (const event of responses) {
    const sender = event.getSender();
    if (!sender || (end && event.getTs() > end.getTs())) continue;
    const previous = newest.get(sender);
    if (!previous || isEventOrderedAfter(event, previous)) newest.set(sender, event);
  }
  const votes = new Map<string, string[] | undefined>();
  newest.forEach((event, sender) =>
    votes.set(sender, parsePollResponseContent(event.getOriginalContent()))
  );
  if (optimisticVote && !end) votes.set(optimisticVote.sender, optimisticVote.answers);
  const voters = new Map(parsedStart.answers.map(({ id }) => [id, new Set<string>()]));
  let totalVoters = 0;
  let myAnswers: string[] = [];
  votes.forEach((vote, sender) => {
    const ids = vote?.every((id) => voters.has(id))
      ? [...new Set(vote)].slice(0, parsedStart.maxSelections)
      : [];
    if (sender === viewerId) myAnswers = ids;
    if (!ids.length) return;
    totalVoters += 1;
    ids.forEach((id) => voters.get(id)?.add(sender));
  });
  const answers = parsedStart.answers.map(({ id }) => {
    const users = [...(voters.get(id) ?? [])];
    return {
      id,
      count: users.length,
      percent: totalVoters ? (users.length / totalVoters) * 100 : 0,
      voters: users,
    };
  });
  const highest = Math.max(0, ...answers.map(({ count }) => count));
  const hasUnreadableStartEdit =
    !!unreadableStartEdit && isEventOrderedAfter(unreadableStartEdit, readableStart);
  // The observer can repaint before the row passes down the newly decrypted start content.
  const latestKind =
    readableStart === rootEvent
      ? parsedStart.kind
      : parsePollStartContent(getLatestMessageContent(rootEvent, readableStart))?.kind;
  return {
    isEnded: !!end || !!optimisticEnd,
    showResults:
      !!end ||
      (!hasUnreadableStartEdit && parsedStart.kind === 'disclosed' && latestKind === 'disclosed'),
    hasResponses: responses.length > 0,
    totalVoters,
    myAnswers,
    undecryptableCount: undecryptable.size + Number(hasUnreadableStartEdit),
    answers,
    winnerIds:
      end && highest ? answers.filter(({ count }) => count === highest).map(({ id }) => id) : [],
  };
};

type Permission = {
  rootEvent: MatrixEvent;
  room: Room;
  viewerId: string | undefined;
  results: PollResults;
  readOnly?: boolean | undefined;
};

const mayAct = ({ rootEvent, room, viewerId, results, readOnly }: Permission): boolean =>
  !!viewerId && !readOnly && !results.isEnded && isConfirmedPollEvent(rootEvent, room);

export const canVoteInPoll = (args: Permission): boolean =>
  mayAct(args) &&
  !!args.viewerId &&
  args.room.currentState.maySendEvent(M_POLL_RESPONSE.name, args.viewerId);

export const canClosePoll = (args: Permission): boolean =>
  mayAct(args) &&
  !!args.viewerId &&
  mayClose(args.rootEvent, args.room, args.viewerId) &&
  args.room.currentState.maySendEvent(M_POLL_END.name, args.viewerId);

export const canEditPoll = (
  args: Permission & { responsesLoaded: boolean; loadFailed: boolean }
): boolean =>
  mayAct(args) &&
  !!args.viewerId &&
  args.viewerId === args.rootEvent.getSender() &&
  args.responsesLoaded &&
  !args.loadFailed &&
  !args.results.hasResponses &&
  args.results.undecryptableCount === 0 &&
  args.room.currentState.maySendEvent(args.rootEvent.getType(), args.viewerId);
