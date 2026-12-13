import React, { useContext, type ReactElement, type ReactNode } from 'react';
import { act } from 'react-test-renderer';
import { ThreadEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { AI_RUN_METADATA_KEY, RUN_ERROR_ACTION_KEY } from '../../matrix/protocol/aiRun';
import {
  RunErrorReceiptsContext,
  runErrorReceiptKey,
} from '../../messages/agent-run/runErrorReceipts';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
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

const renderTimeline = async (room: ReturnType<typeof makeRoom>) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
  let renderer: Renderer | undefined;
  await act(async () => {
    renderer = create(React.createElement(ControlledRoomTimeline, { room }));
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

it.each(['inline', 'sidecar'])('restores room root receipts (%s)', async (source) => {
  const rootId = '$failed';
  const root = makeEvent(rootId, {
    ts: 10,
    isThreadRoot: true,
    threadRootId: rootId,
    sender: '@agent:example.org',
    content:
      source === 'inline'
        ? {
            msgtype: 'm.text',
            body: 'Context window full',
            [AI_RUN_METADATA_KEY]: {
              version: 1,
              error: {
                kind: 'context_window',
                title: 'Context window full',
                summary: 'Compact to continue.',
                action: 'compact',
              },
            },
          }
        : {
            msgtype: 'm.file',
            body: 'Long output.txt',
            url: 'mxc://example.org/long-text',
            'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
          },
  });
  const room = makeRoom({ liveEvents: [root] });
  const sent = Object.assign(
    makeEvent('$sent', {
      ts: 20,
      threadRootId: rootId,
      relation: { rel_type: 'm.thread', event_id: rootId },
      content: {
        msgtype: 'm.text',
        body: '/compact',
        [RUN_ERROR_ACTION_KEY]: { action: 'compact', source_event_id: rootId },
      },
    }),
    { status: null, isState: () => false }
  );
  const thread = room.createThread(rootId, root) as { events: ReturnType<typeof makeEvent>[] };
  Object.assign(thread, { replyToEvent: sent }); // A summary without loaded history is not a receipt.
  const key = runErrorReceiptKey(room.roomId, rootId, rootId, 'compact');
  function ReceiptProbe() {
    return React.createElement('span', {
      'data-receipt': useContext(RunErrorReceiptsContext).has(key),
    });
  }
  messageContentMock.render = (id) => (id === rootId ? React.createElement(ReceiptProbe) : null);

  const opened = await renderTimeline(room);
  expect(opened.root.findByProps({ 'data-receipt': false })).toBeDefined();
  await act(async () => {
    thread.events.push(sent);
    room.__listeners.get(ThreadEvent.NewReply)?.(thread, sent);
    await flushAsyncWork(2);
  });
  expect(opened.root.findByProps({ 'data-receipt': true })).toBeDefined();
  await act(async () => opened.unmount());

  const reopened = await renderTimeline(room);
  expect(reopened.root.findByProps({ 'data-receipt': true })).toBeDefined();
  expect(reopened.root.findAllByProps({ 'data-message-id': '$sent' })).toHaveLength(0);
});
