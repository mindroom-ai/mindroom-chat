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
import { isConfirmedMatrixEventId } from '../threads/threadRouteUtils';
import type { ParsedPollStart, PollResults } from './pollTypes';

export const isConfirmedPollEvent = (event: MatrixEvent, room: Room): boolean => {
  const id = event.getId();
  return (
    isConfirmedMatrixEventId(id) &&
    event.getRoomId() === room.roomId &&
    !event.isState() &&
    event.status === null &&
    !event.isRedacted() &&
    !isKnownRedactedEventId(room, id)
  );
};

const relatesToPoll = (event: MatrixEvent, relType: RelationType, pollId: string) => {
  const relation = event.getRelation();
  return relation?.rel_type === relType && relation.event_id === pollId;
};

export const referencesPoll = (event: MatrixEvent, pollId: string) =>
  relatesToPoll(event, RelationType.Reference, pollId);

export const replacesPollStart = (event: MatrixEvent, pollId: string) =>
  relatesToPoll(event, RelationType.Replace, pollId);

export const isUnreadablePollEvent = (event: MatrixEvent) =>
  event.isDecryptionFailure() || (event.isEncrypted() && event.getType() === 'm.room.encrypted');

export const collectPollStartEdits = (root: MatrixEvent, room: Room, pollId: string) => [
  ...collectMessageEdits(pollId, root, room, getSyncedEdit(pollId)),
  ...(room.relations
    .getChildEventsForEvent(pollId, RelationType.Replace, EventType.RoomMessageEncrypted)
    ?.getRelations() ?? []),
];

const mayClose = (
  rootEvent: MatrixEvent,
  room: Pick<Room, 'currentState'> | undefined,
  userId: string
): boolean =>
  rootEvent.getSender() === userId ||
  !!room?.currentState.maySendRedactionForEvent(rootEvent, userId);

/** Select from poll references the caller already has, before validating ballot contents. */
export const selectPollEvents = (
  rootEvent: MatrixEvent,
  room: Pick<Room, 'currentState'> | undefined,
  ends: Iterable<MatrixEvent>,
  responses: Iterable<MatrixEvent>
) => {
  let end: MatrixEvent | undefined;
  for (const event of ends) {
    const sender = event.getSender();
    if (!sender || event.isRedacted() || !mayClose(rootEvent, room, sender)) continue;
    if (!end || isEventOrderedAfter(end, event)) end = event;
  }
  const latestResponses = new Map<string, MatrixEvent>();
  for (const event of responses) {
    const sender = event.getSender();
    if (!sender || event.isRedacted() || (end && event.getTs() > end.getTs())) continue;
    const previous = latestResponses.get(sender);
    if (!previous || isEventOrderedAfter(event, previous)) latestResponses.set(sender, event);
  }
  return { end, latestResponses };
};

export const derivePollResults = ({
  parsedStart,
  rootEvent,
  room,
  candidateEvents,
  viewerId,
  optimisticVote,
  optimisticEnd,
  responsesLoaded = true,
}: {
  parsedStart: ParsedPollStart;
  rootEvent: MatrixEvent;
  room: Room;
  candidateEvents: Iterable<MatrixEvent>;
  viewerId: string | undefined;
  optimisticVote?: { sender: string; answers: string[] } | undefined;
  optimisticEnd?: boolean | undefined;
  responsesLoaded?: boolean;
}): PollResults => {
  const pollId = rootEvent.getId();
  const responses: MatrixEvent[] = [];
  const ends: MatrixEvent[] = [];
  const undecryptable = new Set<string | undefined>();
  const decrypted = new Set<string | undefined>();
  let readableStart = rootEvent;
  let unreadableStartEdit: MatrixEvent | undefined;
  if (pollId) {
    const considerStartEdit = (edit: MatrixEvent) => {
      if (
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
    collectPollStartEdits(rootEvent, room, pollId).forEach(considerStartEdit);
    for (const event of candidateEvents) {
      if (!referencesPoll(event, pollId)) {
        considerStartEdit(event);
        continue;
      }
      if (!isConfirmedPollEvent(event, room)) continue;
      if (isUnreadablePollEvent(event)) {
        if (event.isDecryptionFailure()) undecryptable.add(event.getId());
        continue;
      }
      decrypted.add(event.getId());
      const type = event.getType();
      if (isPollResponseEventType(type) && event.getSender()) responses.push(event);
      else if (isPollEndEventType(type)) ends.push(event);
    }
  }
  decrypted.forEach((id) => undecryptable.delete(id));

  const { end, latestResponses } = selectPollEvents(rootEvent, room, ends, responses);
  const votes = new Map<string, string[] | undefined>();
  latestResponses.forEach((event, sender) =>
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
  // A cached end may have been redacted during a sync gap. An optimistic end is not confirmation.
  const showResults =
    (!!end && responsesLoaded) ||
    (!hasUnreadableStartEdit && parsedStart.kind === 'disclosed' && latestKind === 'disclosed');
  return {
    isEnded: !!end || !!optimisticEnd,
    showResults,
    hasResponses: responses.length > 0,
    totalVoters,
    myAnswers,
    undecryptableCount: undecryptable.size + Number(hasUnreadableStartEdit),
    answers,
    winnerIds:
      showResults && end && highest
        ? answers.filter(({ count }) => count === highest).map(({ id }) => id)
        : [],
  };
};

type Permission = {
  rootEvent: MatrixEvent;
  room: Room;
  viewerId: string | undefined;
  results: PollResults;
  readOnly?: boolean | undefined;
};

const mayAct = (args: Permission): args is Permission & { viewerId: string } => {
  const { rootEvent, room, viewerId, results, readOnly } = args;
  return !!viewerId && !readOnly && !results.isEnded && isConfirmedPollEvent(rootEvent, room);
};

export const canVoteInPoll = (args: Permission): boolean =>
  mayAct(args) && args.room.currentState.maySendEvent(M_POLL_RESPONSE.name, args.viewerId);

export const canClosePoll = (args: Permission): boolean =>
  mayAct(args) &&
  mayClose(args.rootEvent, args.room, args.viewerId) &&
  args.room.currentState.maySendEvent(M_POLL_END.name, args.viewerId);

export const canEditPoll = (
  args: Permission & { responsesLoaded: boolean; loadFailed: boolean }
): boolean =>
  mayAct(args) &&
  args.viewerId === args.rootEvent.getSender() &&
  args.responsesLoaded &&
  !args.loadFailed &&
  !args.results.hasResponses &&
  args.results.undecryptableCount === 0 &&
  args.room.currentState.maySendEvent(args.rootEvent.getType(), args.viewerId);
