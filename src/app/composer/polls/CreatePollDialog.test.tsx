// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { IEventRelation, MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreatePollDialog } from './CreatePollDialog';

const mocks = vi.hoisted(() => ({
  sendPollStart: vi.fn(),
  client: { getUserId: (): string => '@me:example.org' },
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mocks.client }));
vi.mock('../../event-store/polls/pollActions', () => ({ sendPollStart: mocks.sendPollStart }));
vi.mock('../../ui/Modal500', () => ({
  Modal500: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));

const makeRoom = () => {
  mocks.sendPollStart.mockResolvedValue('$poll:example.org');
  return { roomId: '!room:example.org' } as Room;
};

const question = 'Where should we meet?';
const draft = {
  question,
  answers: [
    { id: expect.any(String), text: 'Park' },
    { id: expect.any(String), text: 'Cafe' },
  ],
  kind: 'disclosed',
  maxSelections: 1,
};
const submitPoll = () => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Question' }), {
    target: { value: question },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Answer 1' }), {
    target: { value: 'Park' },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Answer 2' }), {
    target: { value: 'Cafe' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create poll' }));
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

    await act(async () => submitPoll());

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

    await act(async () => submitPoll());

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
    await act(async () => submitPoll());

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
      submitPoll();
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

    await act(async () => submitPoll());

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

    await act(async () => submitPoll());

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
