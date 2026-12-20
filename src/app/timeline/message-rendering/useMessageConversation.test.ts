import { createClient, Direction, MatrixEvent, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import { SUPPRESS_PUSH_KEY } from '../../matrix/protocol/aiRun';
import { indexMessageConversations } from './useMessageConversation';

const message = (
  id: string,
  rel_type?: string,
  event_id = '$root',
  type = 'm.room.message',
  content: Record<string, unknown> = {}
) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    type,
    sender: '@reader:example.org',
    content: {
      msgtype: 'm.text',
      body: 'Example',
      ...(rel_type && { 'm.relates_to': { rel_type, event_id } }),
      ...content,
    },
  });

it('tracks a restored root through reply arrival and older linked thread history', async () => {
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const userId = '@reader:example.org';
  const fetchFn = vi.fn<typeof fetch>();
  const mx = createClient({ baseUrl: 'https://example.org', userId, fetchFn });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  const root = message('$root');
  const latest = () =>
    indexMessageConversations(room.getLiveTimeline().getEvents(), room.getUnfilteredTimelineSet(), {
      room,
    })(root, '$root');
  try {
    await room.addLiveEvents([root], { fromCache: true, addToState: false });
    expect(latest()).toEqual({
      threadId: undefined,
      latestEventId: '$root',
      isLatestInConversation: true,
    });

    const reply = message('$reply', 'm.thread');
    await room.addLiveEvents([reply], { fromCache: true, addToState: false });
    const thread = room.getThread('$root')!;
    expect(thread.events).toContain(reply);
    const continued = {
      threadId: '$root',
      latestEventId: '$reply',
      isLatestInConversation: false,
    };
    expect(latest()).toEqual(continued);

    const threadSet = thread.getUnfilteredTimelineSet();
    const older = threadSet.addTimeline();
    older.setNeighbouringTimeline(thread.liveTimeline, Direction.Forward);
    thread.liveTimeline.setNeighbouringTimeline(older, Direction.Backward);
    threadSet.addEventsToTimeline([message('$older', 'm.thread')], true, false, older, null);
    expect(latest()).toEqual(continued);
    expect(fetchFn).not.toHaveBeenCalled();
  } finally {
    Thread.hasServerSideSupport = previousSupport;
  }
});

it('advances only for a later real message in the same loaded conversation', () => {
  const root = message('$root');
  const answer = message('$answer', 'm.thread');
  const noise = [
    message('$edited', 'm.replace', '$answer'),
    message('$reaction', 'm.annotation', '$answer', 'm.reaction'),
    message('$elsewhere', 'm.thread', '$other'),
    message('$room'),
    message('~pending', 'm.thread'),
  ];
  const rows = [message('$older', 'm.thread'), root, answer, ...noise];
  expect(indexMessageConversations(rows)(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
  const continued = message('$continued', 'm.thread');
  const lookup = indexMessageConversations([...rows, continued]);
  expect(lookup(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$continued',
    isLatestInConversation: false,
  });
  expect(lookup(root, '$root').threadId).toBe('$root');
  expect(lookup(continued, '$continued').isLatestInConversation).toBe(true);
});

it('does not advance a chronological conversation for a link marker shown by Show hidden', () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  const answer = message('$answer');
  const marker = new MatrixEvent({
    event_id: '$marker',
    room_id: room.roomId,
    type: 'm.room.encrypted',
    sender: '@reader:example.org',
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      'm.relates_to': { rel_type: 'm.reference', event_id: '$root' },
      [SUPPRESS_PUSH_KEY]: true,
    },
  });
  const visible = (showHiddenEvents: boolean) =>
    [answer, marker].filter((event) =>
      isRenderableEvent(event, room, undefined, new Set(), showHiddenEvents, false, false, true)
    );
  expect(visible(false)).toEqual([answer]);
  expect(visible(true)).toEqual([answer, marker]);
  const lookup = indexMessageConversations(visible(true), undefined, {
    room,
    includeSdkThreads: false,
  });
  expect(lookup(answer, '$answer')).toEqual({
    threadId: undefined,
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
});

it('counts a finished streaming answer at its original position and ID', () => {
  const root = message('$root');
  const answer = message('$answer', 'm.thread', '$root', 'm.room.message', { msgtype: 'm.notice' });
  const waiting = message('$waiting', 'm.thread', '$root', 'm.room.message', {
    msgtype: 'm.notice',
  });
  const edit = message('$edit', 'm.replace', '$answer', 'm.room.message', {
    'm.new_content': { msgtype: 'm.text', body: 'Finished' },
  });
  const rows = [root, answer, waiting, edit];
  expect(indexMessageConversations(rows)(answer, '$answer').latestEventId).toBe('$root');
  answer.makeReplaced(edit);
  expect(indexMessageConversations(rows)(answer, '$answer')).toEqual({
    threadId: '$root',
    latestEventId: '$answer',
    isLatestInConversation: true,
  });
  const reply = message('$reply', 'm.thread');
  expect(
    indexMessageConversations([root, answer, waiting, reply, edit])(answer, '$answer').latestEventId
  ).toBe('$reply');
});

it.each(['m.poll.start', 'org.matrix.msc3381.poll.start'])(
  'counts a subsequent %s poll in the same conversation',
  (pollType) => {
    const root = message('$root');
    const answer = message('$answer', 'm.thread');
    const poll = message('$poll', 'm.thread', '$root', pollType, { msgtype: undefined });
    expect(indexMessageConversations([root, answer, poll])(answer, '$answer')).toEqual({
      threadId: '$root',
      latestEventId: '$poll',
      isLatestInConversation: false,
    });
  }
);
