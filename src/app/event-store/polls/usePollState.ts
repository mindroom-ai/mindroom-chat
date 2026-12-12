import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { findPollObserver, idlePollSnapshot, observePoll } from './pollHydration';
import { derivePollResults, isConfirmedPollEvent } from './pollTally';
import type { ParsedPollStart } from './pollTypes';

export function usePollState(
  mx: MatrixClient,
  room: Room | undefined,
  rootEvent: MatrixEvent,
  parsedStart: ParsedPollStart | undefined,
  viewerId: string | undefined
) {
  const pollId =
    room && parsedStart && isConfirmedPollEvent(rootEvent, room) ? rootEvent.getId() : undefined;
  const getObserver = useCallback(
    () => (room && pollId ? findPollObserver(room, pollId) : undefined),
    [room, pollId]
  );
  const getSnapshot = useCallback(
    () => getObserver()?.getSnapshot() ?? idlePollSnapshot,
    [getObserver]
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (room && pollId) return observePoll(mx, room, pollId, rootEvent, listener);
      return () => undefined;
    },
    [mx, room, pollId, rootEvent]
  );
  const { events, responsesLoaded, loadFailed, vote, end } = useSyncExternalStore(
    subscribe,
    getSnapshot
  );
  return {
    results:
      room && parsedStart
        ? derivePollResults({
            parsedStart,
            rootEvent,
            room,
            candidateEvents: events,
            viewerId,
            responsesLoaded,
            optimisticVote: vote?.answers
              ? { sender: vote.sender, answers: vote.answers }
              : undefined,
            optimisticEnd: !!end,
          })
        : undefined,
    responsesLoaded,
    loadFailed,
    retry: () => getObserver()?.retry(),
    voteUnconfirmed: !!vote,
    votePending: !!vote && !vote.eventId,
    endPending: !!end && !end.eventId,
  };
}
