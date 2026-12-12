// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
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

it.each(POLL_START_EVENT_TYPES)(
  'passes effective content and the read-only flag to a %s card',
  (type) => {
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
            edited
          />
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
    expect(screen.getByTestId('poll')).toHaveTextContent('Where to cycle?');
    expect(screen.getByTestId('poll')).toHaveAttribute('data-edited', 'true');
    expect(screen.getByTestId('poll')).toHaveAttribute('data-readonly', 'true');
  }
);
