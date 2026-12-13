import React, { type ReactElement, type ReactNode } from 'react';
import { act } from 'react-test-renderer';
import { MatrixClient, MatrixEvent, Room, RoomEvent, RoomState, ThreadEvent } from 'matrix-js-sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  AI_RUN_METADATA_KEY,
  getAiRunInfo,
  RUN_ERROR_ACTION_KEY,
} from '../../matrix/protocol/aiRun';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getClickableByText,
  makeEvent,
  makeRoom,
  matrixClientMock,
  messageContentMock,
  threadResolutionMapMock,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

// The Threads view shows a thread chip under a room message only once its thread has a reply.

type Renderer = ReturnType<typeof create>;

const findElement = (
  node: ReactNode,
  predicate: (element: ReactElement) => boolean
): ReactElement | undefined => {
  if (!React.isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  const { children } = node.props as { children?: ReactNode };
  return React.Children.toArray(children)
    .map((child) => findElement(child, predicate))
    .find((child): child is ReactElement => child !== undefined);
};

/** The thread chip under a room row, or undefined when the row shows none. */
const chipOf = async (renderer: Renderer, eventId: string) => {
  const { ThreadBadge } = await import('../ThreadBadge');
  const message = renderer.root.findByProps({ 'data-message-id': eventId });
  const reactions = (message.props as { reactions?: ReactNode }).reactions;
  return findElement(reactions, (element) => element.type === ThreadBadge)?.props as
    { model: { replyCount: number; isResolved: boolean } } | undefined;
};

const reply = (eventId: string, rootId: string) =>
  makeEvent(eventId, {
    sender: '@bob:example.org',
    ts: 20,
    threadRootId: rootId,
    relation: { rel_type: 'm.thread', event_id: rootId },
  });

const renderTimeline = async (
  room: ReturnType<typeof makeRoom>,
  initialViewMode: 'threaded' | 'classic' = 'threaded'
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
  let renderer: Renderer | undefined;
  await act(async () => {
    renderer = create(React.createElement(ControlledRoomTimeline, { room, initialViewMode }));
    await flushAsyncWork(2);
  });
  if (!renderer) throw new Error('The timeline did not render');
  return renderer;
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline thread chip', () => {
  it('shows a chip under a root with replies and none under a message without any', async () => {
    const root = makeEvent('$root', { ts: 10, isThreadRoot: true });
    const replies = [reply('$reply-1', '$root'), reply('$reply-2', '$root')];
    const plain = makeEvent('$plain', { ts: 30 });
    const room = makeRoom({
      liveEvents: [root, plain],
      threads: [
        {
          id: '$root',
          rootEvent: root,
          events: replies,
          timeline: replies,
          length: 2,
        },
      ] as never[],
    });

    const renderer = await renderTimeline(room);

    expect((await chipOf(renderer, '$root'))?.model.replyCount).toBe(2);
    expect(await chipOf(renderer, '$plain')).toBeUndefined();
  });

  it('shows no chip for a resolved message without replies', async () => {
    const plain = makeEvent('$plain', { ts: 30 });
    threadResolutionMapMock.set('$plain', { isResolved: true, tags: null });
    const room = makeRoom({ liveEvents: [plain] });

    const renderer = await renderTimeline(room);

    expect(renderer.root.findByProps({ 'data-message-id': '$plain' })).toBeDefined();
    expect(await chipOf(renderer, '$plain')).toBeUndefined();
  });

  it("shows the server's reply count before the replies are loaded", async () => {
    const root = makeEvent('$root', {
      ts: 10,
      unsigned: { 'm.relations': { 'm.thread': { count: 3 } } },
    });
    const room = makeRoom({ liveEvents: [root] });

    const renderer = await renderTimeline(room);

    expect((await chipOf(renderer, '$root'))?.model.replyCount).toBe(3);
  });

  it('adds the chip when the first reply arrives', async () => {
    const plain = makeEvent('$plain', { ts: 30 });
    const room = makeRoom({ liveEvents: [plain] });
    const renderer = await renderTimeline(room);
    expect(await chipOf(renderer, '$plain')).toBeUndefined();

    const thread = room.createThread('$plain', plain, [reply('$first-reply', '$plain')]);
    await act(async () => {
      room.__listeners.get(ThreadEvent.New)?.(thread, true);
      room.__listeners.get(ThreadEvent.NewReply)?.(thread);
      room.__listeners.get(ThreadEvent.Update)?.(thread);
      await flushAsyncWork(2);
    });

    expect((await chipOf(renderer, '$plain'))?.model.replyCount).toBe(1);
  });
});

const recoverySources = [
  'timeline',
  'summary reply',
  'bundled reply',
  'synced redaction',
  'Classic summary reply',
];

it.each(recoverySources)('checks the recovery receipt after room reopen: %s', async (source) => {
  const { RunErrorCard } = await import('../../messages/agent-run/RunErrorCard');
  const rootId = '$failed';
  const sender = '@agent:example.org';
  const edit = makeEvent('$failed-edit', {
    ts: 15,
    sender,
    content: {
      msgtype: 'm.text',
      body: 'Context window full',
      [AI_RUN_METADATA_KEY]: {
        version: 1,
        error: {
          kind: 'context_window',
          title: 'Context window full',
          summary: 'Compact the conversation to continue.',
          action: 'compact',
        },
      },
    },
  });
  const root = Object.assign(
    makeEvent(rootId, {
      ts: 10,
      isThreadRoot: true,
      threadRootId: rootId,
      sender,
      content: { msgtype: 'm.text', body: 'Working' },
    }),
    { __editedEvent: edit }
  );
  const room = makeRoom({ liveEvents: [root] });
  const viewer = '@alice:example.org';
  // Keep the render harness, but use the real SDK registry and redaction path.
  const sdk = new Room(
    room.roomId,
    new MatrixClient({ baseUrl: 'https://example.org', userId: viewer }),
    viewer
  );
  const find = room.findEventById;
  sdk.on(RoomEvent.Redaction, (event, _room, threadId) => {
    room.__listeners.get(RoomEvent.Redaction)?.(event, room, threadId);
  });
  const currentState = new RoomState(room.roomId);
  vi.spyOn(currentState, 'maySendEvent').mockReturnValue(true);
  Object.assign(room, {
    getMyMembership: () => 'join',
    currentState,
    addKnownEvent: sdk.addKnownEvent.bind(sdk),
    findEventById: (id: string) => sdk.findEventById(id) ?? find(id),
  });
  const thread = room.createThread(rootId, root) as { events: ReturnType<typeof makeEvent>[] };
  matrixClientMock.getRoom.mockReturnValue(room as never);
  onTestFinished(() => {
    matrixClientMock.getRoom.mockReturnValue(null);
  });
  messageContentMock.render = (_id, { mEvent, roomId, threadId, getContent }) => {
    const aiRun = getAiRunInfo(getContent<Record<string, unknown>>());
    return aiRun?.error
      ? React.createElement(RunErrorCard, { mEvent, roomId, threadId, aiRun, error: aiRun.error })
      : null;
  };
  matrixClientMock.sendMessage.mockImplementation(
    (_roomId: string, threadId: string, content: Record<string, unknown>) => {
      const sent = makeEvent('$sent', {
        ts: 20,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content,
      });
      if (source === 'timeline') thread.events.push(sent);
      else if (source === 'bundled reply') {
        Object.assign(thread, { findEventById: () => undefined });
        root.setUnsigned({
          'm.relations': {
            'm.thread': {
              count: 1,
              'io.mindroom.latest_reply': {
                ...sent.event,
                type: sent.getType(),
                sender: sent.getSender(),
                content,
              },
            },
          },
        });
      } else {
        Object.assign(thread, {
          replyToEvent: new MatrixEvent({
            ...sent.event,
            room_id: room.roomId,
            type: sent.getType(),
            sender: viewer,
            content,
          }),
        });
      }
      return Promise.resolve({ event_id: '$sent' });
    }
  );

  const opened = await renderTimeline(room);
  const compact = getClickableByText(opened, 'Compact');
  await act(async () => {
    (compact.props as { onClick: (event: { detail: number }) => void }).onClick({ detail: 1 });
  });
  expect(matrixClientMock.sendMessage).toHaveBeenCalledWith(
    room.roomId,
    rootId,
    expect.objectContaining({
      body: '/compact',
      [RUN_ERROR_ACTION_KEY]: { source_event_id: rootId, action: 'compact' },
    }),
    expect.any(String)
  );
  expect(opened.root.findByProps({ 'data-run-error-card': 'resumed' })).toBeDefined();
  await act(async () => opened.unmount());

  const reopened = await renderTimeline(
    room,
    source === 'Classic summary reply' ? 'classic' : 'threaded'
  );
  if (source !== 'timeline') expect(thread.events).toEqual([]);
  expect(reopened.root.findByProps({ 'data-message-id': rootId })).toBeDefined();
  expect(reopened.root.findAllByProps({ 'data-message-id': '$sent' })).toHaveLength(0);
  expect(reopened.root.findByProps({ 'data-run-error-card': 'resumed' })).toBeDefined();

  if (source !== 'timeline' && source !== 'summary reply') {
    expect(sdk.findTimelineEventById('$sent')).toBeUndefined();
    await act(async () => {
      await sdk.addLiveEvents(
        [
          new MatrixEvent({
            event_id: '$delete',
            room_id: room.roomId,
            type: 'm.room.redaction',
            sender: viewer,
            origin_server_ts: 40,
            redacts: '$sent',
            content: { redacts: '$sent' },
          }),
        ],
        { addToState: false }
      );
    });
    expect(getClickableByText(reopened, 'Compact')).toBeDefined();
    expect(sdk.findEventById('$sent')?.isRedacted()).toBe(true);
    expect(thread.events).toEqual([]);
  }
});
