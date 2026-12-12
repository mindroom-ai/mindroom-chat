// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { sendPollEnd } from '../../event-store/polls/pollActions';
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
    getRoom: () => ({ roomId: ROOM_ID, getMember: () => null }),
  } as unknown as MatrixClient;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    fixtures.state.responsesLoaded = true;
    fixtures.state.loadFailed = false;
    fixtures.state.endPending = false;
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
    render('disclosed');
    expect(view.getByRole('status').textContent).toBe('Loading poll results…');
    checkDisabled(true);

    fixtures.state.loadFailed = true;
    render('disclosed');
    expect(view.getByRole('status').textContent).toContain('Results may be incomplete.');
    fireEvent.click(view.getByRole('button', { name: 'Retry loading poll results' }));
    expect(fixtures.state.retry).toHaveBeenCalledOnce();
    checkDisabled(true);

    fixtures.state.loadFailed = false;
    fixtures.state.responsesLoaded = true;
    render('disclosed');
    expect(view.queryByRole('status')).toBeNull();
    checkDisabled(false);
  });

  it('keeps the close confirmation open while sending and displays a failure', async () => {
    let failSend: (error: Error) => void = () => undefined;
    vi.mocked(sendPollEnd).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failSend = reject;
      })
    );
    const view = within(container);
    render('disclosed');
    fireEvent.click(view.getByRole('button', { name: 'Close poll' }));
    const confirmation = () => within(screen.getByRole('dialog'));
    fireEvent.click(confirmation().getByRole('button', { name: 'Close poll' }));
    expect(sendPollEnd).toHaveBeenCalledOnce();

    fixtures.state.endPending = true;
    render('disclosed');
    fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeNull();

    fixtures.state.endPending = false;
    await act(async () => failSend(new Error('offline')));
    render('disclosed');
    expect(confirmation().getByRole('alert').textContent).toContain('could not be closed');
    fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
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
