// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { IEventRelation, MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { CreatePollDialog } from './CreatePollDialog';

const mocks = vi.hoisted(() => ({
  sendPollStart: vi.fn(),
  client: { getUserId: (): string => '@me:example.org' },
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mocks.client }));
vi.mock('../../event-store/polls/pollActions', () => ({ sendPollStart: mocks.sendPollStart }));
vi.mock('../../messages/content/PollEditorDialog', () => ({
  PollEditorDialog: ({
    onSubmit,
    onClose,
    initialQuestion,
    submitError,
  }: {
    onSubmit(draft: PollDraft): Promise<void>;
    onClose(): void;
    initialQuestion?: string;
    submitError?: string;
  }) => (
    <div>
      <span>{initialQuestion}</span>
      {submitError && <p role="alert">{submitError}</p>}
      <button
        type="button"
        onClick={() =>
          void onSubmit({
            question: 'Where should we meet?',
            answers: [
              { id: 'answer-one', text: 'Park' },
              { id: 'answer-two', text: 'Cafe' },
            ],
            kind: 'disclosed',
            maxSelections: 1,
          })
        }
      >
        Submit poll
      </button>
      <button type="button" onClick={onClose}>
        Cancel poll
      </button>
    </div>
  ),
}));

const makeRoom = () => {
  mocks.sendPollStart.mockResolvedValue('$poll:example.org');
  return { roomId: '!room:example.org' } as Room;
};

const draft: PollDraft = {
  question: 'Where should we meet?',
  answers: [
    { id: 'answer-one', text: 'Park' },
    { id: 'answer-two', text: 'Cafe' },
  ],
  kind: 'disclosed',
  maxSelections: 1,
};
const plainReply = {
  userId: '@other:example.org',
  eventId: '$reply:example.org',
  body: 'Earlier message',
};

beforeEach(() => mocks.sendPollStart.mockReset());
afterEach(cleanup);

describe('CreatePollDialog', () => {
  it('sends a room poll and notifies the room timeline of its event', async () => {
    const room = makeRoom();
    const onClose = vi.fn();
    const onRoomMessageSent = vi.fn();
    render(
      <CreatePollDialog
        room={room}
        roomId={room.roomId}
        threadingEnabled
        initialQuestion="Where should we meet?"
        onRoomMessageSent={onRoomMessageSent}
        onClose={onClose}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit poll' }));
    });

    expect(mocks.sendPollStart).toHaveBeenCalledWith(mocks.client as MatrixClient, room, draft, {
      threadId: null,
    });
    expect(onRoomMessageSent).toHaveBeenCalledWith('$poll:example.org');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps a poll reply in the original thread and relates it to the replied-to event', async () => {
    const room = makeRoom();
    const replyDraft = {
      ...plainReply,
      relation: {
        event_id: '$root:example.org',
        rel_type: 'm.thread',
      } as IEventRelation,
    };
    render(
      <CreatePollDialog
        room={room}
        roomId={room.roomId}
        threadingEnabled
        replyDraft={replyDraft}
        onClose={() => undefined}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit poll' }));
    });

    expect(mocks.sendPollStart).toHaveBeenCalledWith(mocks.client as MatrixClient, room, draft, {
      threadId: '$root:example.org',
      relation: {
        event_id: '$root:example.org',
        rel_type: 'm.thread',
        is_falling_back: false,
        'm.in_reply_to': { event_id: '$reply:example.org' },
      },
    });
  });

  it('consumes a plain reply without notifying the timeline of a new room root', async () => {
    const room = makeRoom();
    const onClose = vi.fn();
    const onRoomMessageSent = vi.fn();
    const onReplyConsumed = vi.fn();
    render(
      <CreatePollDialog
        room={room}
        roomId={room.roomId}
        threadingEnabled
        replyDraft={plainReply}
        onClose={onClose}
        onRoomMessageSent={onRoomMessageSent}
        onReplyConsumed={onReplyConsumed}
      />
    );
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Submit poll' })));

    expect(mocks.sendPollStart).toHaveBeenCalledWith(mocks.client as MatrixClient, room, draft, {
      threadId: null,
      relation: { 'm.in_reply_to': { event_id: plainReply.eventId } },
    });
    expect(onReplyConsumed).toHaveBeenCalledExactlyOnceWith({
      roomId: room.roomId,
      replyDraft: plainReply,
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onRoomMessageSent).not.toHaveBeenCalled();
  });

  it.each(['unmount', 'destination change', 'account change'])(
    'does not run send completion callbacks after %s',
    async (change) => {
      const room = makeRoom();
      const onClose = vi.fn();
      const onRoomMessageSent = vi.fn();
      const onReplyConsumed = vi.fn();
      let finishSend: (eventId: string) => void = () => undefined;
      mocks.sendPollStart.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finishSend = resolve;
        })
      );
      const props = {
        room,
        roomId: room.roomId,
        threadingEnabled: true,
        onClose,
        onRoomMessageSent,
        onReplyConsumed,
      };
      const client = mocks.client;
      const view = render(
        <CreatePollDialog
          {...props}
          {...(change === 'account change' ? { replyDraft: plainReply } : {})}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Submit poll' }));
      expect(mocks.sendPollStart).toHaveBeenCalledOnce();

      try {
        if (change === 'unmount') view.unmount();
        else if (change === 'destination change') {
          view.rerender(<CreatePollDialog {...props} threadId="$elsewhere:example.org" />);
        } else {
          mocks.client = { getUserId: () => '@another-account:example.org' };
          view.rerender(<CreatePollDialog {...props} replyDraft={plainReply} />);
        }
        await act(async () => finishSend('$poll:example.org'));
      } finally {
        mocks.client = client;
      }
      expect(onClose).not.toHaveBeenCalled();
      expect(onRoomMessageSent).not.toHaveBeenCalled();
      expect(onReplyConsumed).not.toHaveBeenCalled();
    }
  );

  it('keeps the editor open and reports a send failure', async () => {
    const room = makeRoom();
    const onClose = vi.fn();
    mocks.sendPollStart.mockRejectedValueOnce(new Error('M_FORBIDDEN: poll cannot be sent'));
    render(
      <CreatePollDialog room={room} roomId={room.roomId} threadingEnabled onClose={onClose} />
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit poll' }));
    });

    expect(screen.getByRole('alert').textContent).toBe('The poll could not be created. Try again.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('attaches a thread relation to a poll created in a thread', async () => {
    const room = makeRoom();
    render(
      <CreatePollDialog
        room={room}
        roomId={room.roomId}
        threadId="$root:example.org"
        threadingEnabled
        onClose={() => undefined}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit poll' }));
    });

    expect(mocks.sendPollStart).toHaveBeenCalledWith(mocks.client as MatrixClient, room, draft, {
      threadId: '$root:example.org',
      relation: {
        event_id: '$root:example.org',
        rel_type: 'm.thread',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$root:example.org' },
      },
    });
  });
});
