import { EventStatus } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { canClosePoll, canEditPoll, canVoteInPoll, derivePollResults } from './pollTally';
import {
  alice,
  bob,
  chris,
  mod,
  draft,
  end,
  event,
  pollId,
  setupPoll,
  vote,
} from './__tests__/pollTestFixtures';

const setup = () => {
  const { room, root } = setupPoll();
  vi.spyOn(room.currentState, 'maySendRedactionForEvent').mockImplementation(
    (_event, userId) => userId === mod
  );
  vi.spyOn(room.currentState, 'maySendEvent').mockReturnValue(true);
  const args = { parsedStart: draft, rootEvent: root, viewerId: bob, room };
  return { args, root, room };
};

describe('tally', () => {
  it('chooses the latest vote by timestamp and ID, deduplicating before the selection cap', () => {
    const { args } = setup();
    const candidateEvents = [
      vote('$a', bob, 5, ['hill']),
      vote('$z', bob, 5, ['park', 'not-an-option', 'park', 'river', 'hill']),
      vote('$c', chris, 6, ['hill']),
    ];
    const results = derivePollResults({ ...args, candidateEvents });
    expect(results.myAnswers).toEqual(['park', 'river']);
    expect(results.totalVoters).toBe(2);
    expect(results.answers).toEqual([
      { id: 'park', count: 1, percent: 50, voters: [bob] },
      { id: 'river', count: 1, percent: 50, voters: [bob] },
      { id: 'hill', count: 1, percent: 50, voters: [chris] },
    ]);
  });

  it('applies retractions and spoiled latest votes before tallying, and restores the prior vote on redaction', () => {
    const { args, room } = setup();
    const first = vote('$first', bob, 2, ['river']);
    const retract = vote('$retract', bob, 3, []);
    const spoiled = event({
      event_id: '$spoiled',
      sender: bob,
      origin_server_ts: 4,
      type: 'm.poll.response',
      content: {
        'm.poll.response': {},
        'm.relates_to': { rel_type: 'm.reference', event_id: pollId },
      },
    });
    expect(derivePollResults({ ...args, candidateEvents: [first, retract] })).toMatchObject({
      hasResponses: true,
      totalVoters: 0,
    });
    expect(derivePollResults({ ...args, candidateEvents: [first, spoiled] })).toMatchObject({
      hasResponses: true,
      totalVoters: 0,
    });
    spoiled.makeRedacted(event({ type: 'm.room.redaction' }), room);
    expect(derivePollResults({ ...args, candidateEvents: [first, spoiled] }).myAnswers).toEqual([
      'river',
    ]);
  });

  it('picks the earliest authorized non-redacted end, counts votes at its timestamp and includes ties', () => {
    const { args, room } = setup();
    const first = end('$first', mod, 5);
    const candidateEvents = [
      end('$invalid', bob, 3),
      end('$second', alice, 9),
      first,
      vote('$a', bob, 4, ['park']),
      vote('$b', chris, 5, ['hill']),
      vote('$c', bob, 6, ['river']),
    ];
    const results = derivePollResults({ ...args, candidateEvents });
    expect(results).toMatchObject({
      isEnded: true,
      myAnswers: ['park'],
      winnerIds: ['park', 'hill'],
    });
    first.makeRedacted(event({ type: 'm.room.redaction' }), room);
    expect(derivePollResults({ ...args, candidateEvents }).myAnswers).toEqual(['river']);
  });

  it('ignores foreign rooms, state events, local echoes and unrelated references', () => {
    const { args } = setup();
    const pending = vote('$pending', bob, 4, ['park']);
    pending.status = EventStatus.SENDING;
    const raw = pending.event;
    const candidateEvents = [
      pending,
      event({ ...raw, event_id: '$elsewhere', room_id: '!elsewhere:example.org' }),
      event({ ...raw, event_id: '$state', state_key: '' }),
      event({
        ...raw,
        event_id: '$other',
        content: { ...raw.content, 'm.relates_to': { rel_type: 'm.annotation', event_id: pollId } },
      }),
    ];
    expect(derivePollResults({ ...args, candidateEvents }).hasResponses).toBe(false);
  });

  it('only discloses an undisclosed tally after confirmed closure', () => {
    const { args } = setup();
    const parsedStart = { ...draft, kind: 'undisclosed' as const };
    const first = vote('$first', bob, 2, ['park']);
    expect(
      derivePollResults({ ...args, parsedStart, candidateEvents: [first], optimisticEnd: true })
    ).toMatchObject({
      isEnded: true,
      showResults: false,
      myAnswers: ['park'],
    });
    expect(
      derivePollResults({ ...args, parsedStart, candidateEvents: [first, end('$end', alice, 3)] })
        .showResults
    ).toBe(true);
  });
});

it('guards editing independently of active tallies and gates voting and closure on room power', () => {
  const { args, room } = setup();
  const results = derivePollResults({ ...args, candidateEvents: [] });
  const loaded = { ...args, viewerId: alice, results, responsesLoaded: true, loadFailed: false };
  expect(canEditPoll(loaded)).toBe(true);
  expect(canEditPoll({ ...loaded, results: { ...results, hasResponses: true } })).toBe(false);
  expect(canEditPoll({ ...loaded, results: { ...results, undecryptableCount: 1 } })).toBe(false);
  expect(canEditPoll({ ...loaded, responsesLoaded: false })).toBe(false);
  expect(canEditPoll({ ...loaded, viewerId: mod })).toBe(false);
  expect(canClosePoll({ ...loaded, viewerId: mod })).toBe(true);
  expect(canClosePoll({ ...loaded, viewerId: bob })).toBe(false);
  expect(canVoteInPoll(loaded)).toBe(true);
  expect(canVoteInPoll({ ...loaded, readOnly: true })).toBe(false);
  vi.mocked(room.currentState.maySendEvent).mockReturnValue(false);
  expect(canEditPoll(loaded)).toBe(false);
  expect(canClosePoll(loaded)).toBe(false);
  expect(canVoteInPoll(loaded)).toBe(false);
});
