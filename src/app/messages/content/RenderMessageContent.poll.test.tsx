// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { getLatestMessageContent } from '../../matrix/room';
import {
  buildPollEditContent,
  buildPollStartContent,
  POLL_START_EVENT_TYPES,
  readPollQuestionText,
} from '../../event-store/polls/pollProtocol';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { RenderMessageContent } from './RenderMessageContent';

vi.mock('./PollCard', () => ({
  PollCard: ({
    content,
    readOnly,
    edited,
  }: {
    content: unknown;
    readOnly?: boolean;
    edited?: boolean;
  }) => (
    <p data-testid="poll" data-edited={edited} data-readonly={readOnly}>
      {readPollQuestionText(content)}
    </p>
  ),
}));

afterEach(cleanup);

it.each(
  POLL_START_EVENT_TYPES.flatMap(
    (type) =>
      [
        [type, false],
        [type, true],
      ] as const
  )
)('renders the edited %s poll with passive=%s', async (type, passive) => {
  const roomId = '!polls:example.org';
  const sender = '@writer:example.org';
  const mx = { getRoom: () => null, getUserId: () => sender } as unknown as MatrixClient;
  const draft: PollDraft = {
    question: 'Where to walk?',
    kind: 'disclosed',
    maxSelections: 1,
    answers: [
      { id: 'first', text: 'Hill' },
      { id: 'second', text: 'River' },
    ],
  };
  const root = new MatrixEvent({
    room_id: roomId,
    sender,
    event_id: '$poll',
    type,
    origin_server_ts: 1,
    content: buildPollStartContent(draft, type),
  });
  const edit = new MatrixEvent({
    room_id: roomId,
    sender,
    event_id: '$edit',
    type,
    origin_server_ts: 2,
    content: buildPollEditContent(type, '$poll', { ...draft, question: 'Where to cycle?' }),
  });
  render(
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{}}>
        <RenderMessageContent
          mEvent={root}
          roomId={roomId}
          displayName="Writer"
          msgType=""
          ts={1}
          getContent={<T,>() => getLatestMessageContent(root, edit) as T}
          htmlReactParserOptions={{}}
          linkifyOpts={{}}
          readOnly
          passive={passive}
          edited
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
  if (passive) {
    expect(screen.getByRole('heading', { name: 'Where to cycle?' })).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Hill',
      'River',
    ]);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('poll')).toBeNull();
    return;
  }
  const card = await screen.findByTestId('poll');
  expect(card.textContent).toBe('Where to cycle?');
  expect(card.getAttribute('data-edited')).toBe('true');
  expect(card.getAttribute('data-readonly')).toBe('true');
});
