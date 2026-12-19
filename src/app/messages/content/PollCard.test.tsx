// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { sendPollEnd, sendPollVote } from '../../event-store/polls/pollActions';
import type { ParsedPollStart } from '../../event-store/polls/pollTypes';
import { PollCard } from './PollCard';
import * as css from './PollCard.css';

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
          {
            id: 'a',
            count: 2,
            percent: 100,
            voters: ['@reader:example.org', '@david:example.org'],
          },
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
vi.mock('../../event-store/polls/pollProtocol', () => ({
  parsePollStartContent: () => fixtures.parsed,
}));
vi.mock('../../event-store/polls/usePollState', () => ({ usePollState: () => fixtures.state }));
vi.mock('../../event-store/polls/pollTally', () => ({
  canClosePoll: ({ readOnly, results }: { readOnly?: boolean; results: { isEnded: boolean } }) =>
    !readOnly && !results.isEnded,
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
    getRoom: () => ({
      roomId: ROOM_ID,
      getMember: (userId: string) => ({
        name: userId === '@reader:example.org' ? 'Claire Rivera' : 'David Chen',
        getMxcAvatarUrl: () => undefined,
      }),
    }),
  } as unknown as MatrixClient;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    fixtures.state.results.myAnswers = ['a'];
    fixtures.state.responsesLoaded = true;
    fixtures.state.loadFailed = false;
    fixtures.state.votePending = false;
    fixtures.state.endPending = false;
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  const renderCard = (kind: 'disclosed' | 'undisclosed', ended = false, readOnly = false) => {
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
          <PollCard mEvent={event} content={{}} roomId={ROOM_ID} readOnly={readOnly} />
        </MatrixClientProvider>
      )
    );
  };

  it('does not mount disclosed tally details for an open undisclosed poll', () => {
    renderCard('undisclosed');
    expect(container.textContent).toContain('Results hidden until poll ends.');
    expect(container.textContent).not.toContain('2 votes');
    expect(container.textContent).not.toContain('100%');
    expect(container.textContent).not.toContain('View voters');
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.textContent).toContain('Staging');
  });

  it('shows tallies after a disclosed poll ends', () => {
    renderCard('disclosed', true);
    expect(container.textContent).toContain('2 votes');
    expect(container.textContent).toContain('100%');
    expect(container.textContent).toContain('Poll closed');
    expect(container.querySelector('[aria-label="Poll answers"]')).not.toBeNull();
  });

  it('wraps each voter fallback in its own avatar and omits empty stacks', () => {
    renderCard('disclosed');
    const view = within(container);
    const staging = view.getByRole('radio', { name: 'Staging' });
    const production = view.getByRole('radio', { name: 'Production' });
    expect(
      staging.querySelectorAll(`.${css.VoterAvatars} > .${css.Avatar} > [data-avatar-fallback-id]`)
    ).toHaveLength(2);
    expect(production.querySelector(`.${css.VoterAvatars}`)).toBeNull();
  });

  it('separates expanded voter names with a comma and keeps their own direction', () => {
    renderCard('disclosed');
    const view = within(container);
    const toggle = view.getByRole('button', { name: 'View voters', expanded: false });
    expect(view.queryByRole('region', { name: 'View voters' })).toBeNull();

    fireEvent.click(toggle);
    const voters = view.getByRole('region', { name: 'View voters' });
    expect(toggle.getAttribute('aria-controls')).toBe(voters.id);
    expect(view.getByRole('button', { name: 'Hide voters', expanded: true })).toBe(toggle);
    expect(voters.textContent).toContain('Claire Rivera, David Chen');
    expect(
      [...voters.querySelectorAll('span[dir="auto"]')].map((name) => name.textContent)
    ).toEqual(['Claire Rivera', 'David Chen']);

    fireEvent.click(toggle);
    expect(view.getByRole('button', { name: 'View voters', expanded: false })).toBe(toggle);
    expect(view.queryByRole('region', { name: 'View voters' })).toBeNull();
  });

  it('disables voting and closing until poll history loads successfully', () => {
    const view = within(container);
    const checkDisabled = (disabled: boolean) => {
      const controls = [
        ...view.getAllByRole('radio'),
        view.getByRole('button', { name: 'Close poll' }),
      ];
      for (const control of controls) expect(control.hasAttribute('disabled')).toBe(disabled);
    };

    fixtures.state.responsesLoaded = false;
    renderCard('disclosed');
    expect(view.getByRole('status').textContent).toBe('Loading poll results…');
    checkDisabled(true);

    fixtures.state.loadFailed = true;
    renderCard('disclosed');
    expect(view.getByRole('status').textContent).toContain('Results may be incomplete.');
    fireEvent.click(view.getByRole('button', { name: 'Retry loading poll results' }));
    expect(fixtures.state.retry).toHaveBeenCalledOnce();
    checkDisabled(true);

    fixtures.state.loadFailed = false;
    fixtures.state.responsesLoaded = true;
    renderCard('disclosed');
    expect(view.queryByRole('status')).toBeNull();
    checkDisabled(false);
  });

  it('hides Remove vote while sending and restores it after failure', async () => {
    let failSend: (error: Error) => void = () => undefined;
    const sendVote = vi.mocked(sendPollVote);
    sendVote.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failSend = reject;
      })
    );
    renderCard('disclosed');
    const view = within(container);
    fireEvent.click(view.getByRole('button', { name: 'Remove vote' }));
    expect(sendVote).toHaveBeenCalledWith(mx, expect.anything(), '$poll', []);

    const previousAnswers = fixtures.state.results.myAnswers;
    fixtures.state.results.myAnswers = [];
    fixtures.state.votePending = true;
    renderCard('disclosed');
    expect(view.queryByRole('button', { name: 'Remove vote' })).toBeNull();
    expect(view.getByRole('radio', { name: 'Staging' }).getAttribute('aria-checked')).toBe('false');
    expect(view.getByRole('status').textContent).toBe('Sending vote…');

    fixtures.state.results.myAnswers = previousAnswers;
    fixtures.state.votePending = false;
    await act(async () => failSend(new Error('offline')));
    expect(view.getByRole('radio', { name: 'Staging' }).getAttribute('aria-checked')).toBe('true');
    expect(view.getByRole('alert').textContent).toBe('Your vote could not be sent. Try again.');
    const remove = view.getByRole('button', { name: 'Remove vote' });
    expect(remove.hasAttribute('disabled')).toBe(false);
    fireEvent.click(remove);
    expect(sendVote).toHaveBeenCalledTimes(2);
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('keeps the close confirmation open while sending and displays a failure', async () => {
    let failSend: (error: Error) => void = () => undefined;
    vi.mocked(sendPollEnd).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failSend = reject;
      })
    );
    const view = within(container);
    renderCard('disclosed');
    fireEvent.click(view.getByRole('button', { name: 'Close poll' }));
    const confirmation = () => within(screen.getByRole('dialog'));
    fireEvent.click(confirmation().getByRole('button', { name: 'Close poll' }));
    expect(sendPollEnd).toHaveBeenCalledOnce();

    fixtures.state.endPending = true;
    renderCard('disclosed');
    fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeNull();

    fixtures.state.endPending = false;
    await act(async () => failSend(new Error('offline')));
    renderCard('disclosed');
    expect(confirmation().getByRole('alert').textContent).toContain('could not be closed');
    fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sendPollEnd).toHaveBeenCalledOnce();
  });

  it('keeps voting controls out of read-only poll cards', () => {
    renderCard('disclosed', false, true);
    expect(container.querySelector('button[role="radio"]')?.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).not.toContain('Remove vote');
  });
});
