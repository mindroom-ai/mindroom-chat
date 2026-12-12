import {
  M_POLL_END,
  M_POLL_RESPONSE,
  M_POLL_START,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
import { getMessageRelation } from '../../matrix/send/composeMessageRelation';
import { isConfirmedMatrixEventId } from '../threads/threadRouteUtils';
import { findPollObserver } from './pollHydration';
import {
  buildPollEditContent,
  buildPollEndContent,
  buildPollResponseContent,
  buildPollStartContent,
  isPollStartEventType,
  parsePollStartContent,
  validatePollDraft,
} from './pollProtocol';
import { canEditPoll, derivePollResults } from './pollTally';
import type { PollDraft } from './pollTypes';

// TimelineEvents omits stable poll starts and both response namespaces.
const send = async (
  mx: MatrixClient,
  room: Room,
  threadId: string | null,
  type: string,
  content: object
) => {
  if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) throw new Error('Poll event is too large');
  const txnId = mx.makeTxnId();
  try {
    return await mx.sendEvent(room.roomId, threadId, type as never, content as never, txnId);
  } catch (error) {
    discardFailedLocalEcho(mx, room.getEventForTxnId(txnId));
    throw error;
  }
};

export const sendPollStart = async (
  mx: MatrixClient,
  room: Room,
  draft: PollDraft,
  {
    threadId,
    relation = getMessageRelation(undefined, undefined, threadId ?? undefined),
  }: {
    threadId?: string | null;
    relation?: Record<string, unknown>;
  } = {}
) => {
  if (validatePollDraft(draft)) throw new Error('Invalid poll draft');
  const { event_id: eventId } = await send(mx, room, threadId ?? null, M_POLL_START.name, {
    ...buildPollStartContent(draft),
    ...(relation && { 'm.relates_to': relation }),
  });
  return eventId;
};

export const sendPollEdit = async (
  mx: MatrixClient,
  room: Room,
  rootEvent: MatrixEvent,
  draft: PollDraft
) => {
  const pollId = rootEvent.getId();
  const type = rootEvent.getType();
  const parsedStart = parsePollStartContent(rootEvent.getContent());
  if (!pollId || !isPollStartEventType(type) || !parsedStart || validatePollDraft(draft))
    throw new Error('Invalid poll edit');
  const observer = findPollObserver(room, pollId);
  const state = observer?.getSnapshot();
  const viewerId = mx.getUserId() ?? undefined;
  if (
    !observer ||
    !state ||
    state.vote ||
    state.end ||
    !canEditPoll({
      rootEvent,
      room,
      viewerId,
      results: derivePollResults({
        parsedStart,
        rootEvent,
        room,
        viewerId,
        candidateEvents: observer.getCandidateEvents(),
      }),
      responsesLoaded: state.responsesLoaded,
      loadFailed: state.loadFailed,
    })
  )
    throw new Error('Poll can no longer be edited');
  await send(mx, room, null, type, buildPollEditContent(type, pollId, draft));
};

const mutate = async (
  mx: MatrixClient,
  room: Room,
  pollId: string,
  kind: 'vote' | 'end',
  content: object,
  answers?: string[]
) => {
  const sender = mx.getUserId();
  if (!sender || !isConfirmedMatrixEventId(pollId)) throw new Error('Invalid poll relation');
  const settle = findPollObserver(room, pollId)?.startMutation(kind, {
    sender,
    ...(answers && { answers }),
  });
  try {
    const response = await send(
      mx,
      room,
      null,
      kind === 'vote' ? M_POLL_RESPONSE.name : M_POLL_END.name,
      content
    );
    settle?.(response.event_id);
  } catch (error) {
    settle?.();
    throw error;
  }
};

export const sendPollVote = (mx: MatrixClient, room: Room, pollId: string, answers: string[]) =>
  mutate(mx, room, pollId, 'vote', buildPollResponseContent(pollId, answers), answers);

export const sendPollEnd = (mx: MatrixClient, room: Room, pollId: string) =>
  mutate(mx, room, pollId, 'end', buildPollEndContent(pollId));
