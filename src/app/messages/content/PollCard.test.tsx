// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { ParsedPollStart } from '../../event-store/polls/pollTypes';
import { PollCard } from './PollCard';

const fixtures = vi.hoisted(() => {
  const parsed: ParsedPollStart = {
    question: 'Which environment?',
    answers: [
      { id: 'a', text: 'Staging' },
      { id: 'b', text: 'Production' },
    ],
    kind: 'undisclosed',
    maxSelections: 1,
  };
  return {
    parsed,
    state: {
      results: {
        isEnded: false,
        hasResponses: true,
        showResults: false,
        totalVoters: 2,
        myAnswers: ['a'],
        undecryptableCount: 0,
        answers: [
          { id: 'a', count: 2, percent: 100, voters: ['@reader:example.org'] },
          { id: 'b', count: 0, percent: 0, voters: [] },
        ],
        winnerIds: [],
      },
      responsesLoaded: true,
      loadFailed: false,
      retry: vi.fn(),
      voteUnconfirmed: false,
      votePending: false,
      endPending: false,
    },
  };
});
vi.mock('../../avatars/UserAvatar', () => ({
  UserAvatar: ({ userId }: { userId: string }) => <span data-user-id={userId} />,
}));
vi.mock('../../event-store/polls/pollProtocol', () => ({
  parsePollStartContent: () => fixtures.parsed,
}));
vi.mock('../../event-store/polls/usePollState', () => ({ usePollState: () => fixtures.state }));
vi.mock('../../event-store/polls/pollTally', () => ({
  canClosePoll: () => false,
  canEditPoll: () => false,
  canVoteInPoll: ({ readOnly }: { readOnly?: boolean }) => !readOnly,
}));
vi.mock('../../event-store/polls/pollActions', () => ({
  sendPollEnd: vi.fn(),
  sendPollEdit: vi.fn(),
  sendPollVote: vi.fn().mockResolvedValue(undefined),
}));

const ROOM_ID = '!poll-room:example.org';

describe('PollCard', () => {
  let container: HTMLDivElement;
  let root: Root;
  const mx = {
    getUserId: () => '@reader:example.org',
    getRoom: () => ({ roomId: ROOM_ID, getMember: () => null }),
  } as unknown as MatrixClient;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  const render = (kind: 'disclosed' | 'undisclosed', ended = false) => {
    fixtures.parsed.kind = kind;
    fixtures.state.results = {
      ...fixtures.state.results,
      isEnded: ended,
      showResults: kind === 'disclosed' || ended,
    };
    const event = new MatrixEvent({
      event_id: '$poll',
      room_id: ROOM_ID,
      sender: '@author:example.org',
      type: 'm.poll.start',
      origin_server_ts: 1,
      content: {},
    });
    act(() =>
      root.render(
        <MatrixClientProvider value={mx}>
          <PollCard mEvent={event} content={{}} roomId={ROOM_ID} />
        </MatrixClientProvider>
      )
    );
  };

  it('does not mount disclosed tally details for an open undisclosed poll', () => {
    render('undisclosed');
    expect(container.textContent).toContain('Results hidden until poll ends.');
    expect(container.textContent).not.toContain('2 votes');
    expect(container.textContent).not.toContain('100%');
    expect(container.textContent).not.toContain('View voters');
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.textContent).toContain('Staging');
  });

  it('shows tallies after a disclosed poll ends', () => {
    render('disclosed', true);
    expect(container.textContent).toContain('2 votes');
    expect(container.textContent).toContain('100%');
    expect(container.textContent).toContain('Poll closed');
    expect(container.querySelector('[aria-label="Poll answers"]')).not.toBeNull();
  });

  it('keeps voting controls out of read-only poll cards', () => {
    fixtures.parsed.kind = 'disclosed';
    const event = new MatrixEvent({
      event_id: '$poll',
      room_id: ROOM_ID,
      sender: '@author:example.org',
      type: 'm.poll.start',
      origin_server_ts: 1,
      content: {},
    });
    act(() =>
      root.render(
        <MatrixClientProvider value={mx}>
          <PollCard mEvent={event} content={{}} roomId={ROOM_ID} readOnly />
        </MatrixClientProvider>
      )
    );
    expect(container.querySelector('button[role="radio"]')?.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).not.toContain('Remove vote');
  });
});
