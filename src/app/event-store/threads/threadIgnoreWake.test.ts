import {
  Direction,
  EventStatus,
  EventType,
  MatrixClient,
  MatrixEvent,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { trackPendingThreadEvent } from '../cache/pendingThreadEvents';
import { draft } from '../polls/__tests__/pollTestFixtures';
import { buildPollEditContent, buildPollStartContent } from '../polls/pollProtocol';
import { loadRoomStandaloneRoots } from './roomStandaloneRoots';
import {
  computeThreadIgnoreWatermarkTs,
  eventDirectlyMentionsUser,
  getThreadIgnoreEventRootId,
  isThreadCurrentlyIgnored,
  shouldEventWakeIgnoredThread,
} from './threadIgnoreWake';
import { buildThreadRecord } from './threadRecord';

const userId = '@gardener:example.org';
const author = '@baker:example.org';
const roomId = '!garden:example.org';
const threadRootId = '$garden-bed';
const mention = { 'm.mentions': { user_ids: [userId] } };
const entry = { ignored_at: 500, watermark_ts: 100 };

const message = (
  id: string,
  ts: number,
  content: Record<string, unknown> = {},
  sender = author
): MatrixEvent =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender,
    type: EventType.RoomMessage,
    origin_server_ts: ts,
    content: { msgtype: 'm.text', body: 'Water the seedlings', ...content },
  });
const reply = (
  id: string,
  ts: number,
  content: Record<string, unknown> = {},
  sender = author
): MatrixEvent =>
  message(
    id,
    ts,
    { ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: threadRootId } },
    sender
  );
const edit = (
  target: string,
  ts: number,
  content: Record<string, unknown>,
  sender = author
): MatrixEvent =>
  message(
    `$edit-${ts}`,
    ts,
    {
      'm.new_content': { msgtype: 'm.text', body: 'Water the seedlings', ...content },
      'm.relates_to': { rel_type: 'm.replace', event_id: target },
    },
    sender
  );

const pollReply = (event: Partial<IEvent>) =>
  new MatrixEvent({
    event_id: '$poll',
    room_id: roomId,
    origin_server_ts: 105,
    sender: userId,
    ...event,
    content: {
      ...event.content,
      'm.relates_to': { rel_type: 'm.thread', event_id: threadRootId },
    },
  });

const setup = (root = message(threadRootId, 50)) => {
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomMember,
      state_key: userId,
      room_id: roomId,
      sender: userId,
      content: { membership: 'join', displayname: 'Rosé' },
    }),
  ]);
  const scope = { room, threadRootId, userId, entry };
  return {
    room,
    root,
    scope,
    ignored: () => isThreadCurrentlyIgnored(scope),
    wakes: (event: MatrixEvent, toStartOfTimeline = false) =>
      shouldEventWakeIgnoredThread({ ...scope, event, toStartOfTimeline }),
  };
};

it('wakes for direct Matrix mentions after the watermark, not for @room, malformed metadata, or backfill', () => {
  const { wakes } = setup();
  expect(wakes(reply('$room', 101, { 'm.mentions': { room: true }, body: 'Rosé, @room' }))).toBe(
    false
  );
  expect(wakes(reply('$malformed', 101, { 'm.mentions': null, body: userId }))).toBe(false);
  expect(wakes(reply('$both', 101, { 'm.mentions': { room: true, user_ids: [userId] } }))).toBe(
    true
  );
  expect(wakes(reply('$equal', 100, mention))).toBe(false);
  expect(wakes(reply('$backfill', 101, mention), true)).toBe(false);
});

it('does not wake for a marked approval notice or a replacement marked only in new content', () => {
  const { room, wakes, ignored } = setup();
  const approval = { msgtype: 'm.notice', 'io.mindroom.tool_approval': true };
  const target = reply('$ordinary', 90);
  room.getUnfilteredTimelineSet().addLiveEvent(target, { addToState: false });
  expect([
    wakes(reply('$approval', 120, { ...approval, ...mention })),
    wakes(edit('$ordinary', 130, { ...approval, ...mention })),
    ignored(),
  ]).toEqual([false, false, true]);
});

it('recognizes legacy matrix.to links and whole names without using the quoted fallback', () => {
  const { room } = setup();
  const directly = (content: Record<string, unknown>) =>
    eventDirectlyMentionsUser(room, message('$note', 101, content), userId);
  expect(
    directly({
      formatted_body: `<a href="https://matrix.to/#/${encodeURIComponent(userId)}">Seed beds</a>`,
    })
  ).toBe(true);
  expect(directly({ body: `Ask ${userId} to water the seedlings.` })).toBe(true);
  expect(directly({ body: 'Ask (ROSÉ) to water the seedlings.' })).toBe(true);
  expect(directly({ body: 'roséwood and @room' })).toBe(false);
  expect(directly({ body: `> <${userId}> Check the bulbs\n\nWater the seedlings` })).toBe(false);
});

it('wakes on a mention-adding edit even before the SDK applies it, including an edit to the root', () => {
  const { root, room, wakes, ignored } = setup();
  const replacement = edit(threadRootId, 130, mention);
  expect(getThreadIgnoreEventRootId(room, replacement)).toBe(threadRootId);
  expect(wakes(edit(threadRootId, 130, mention, '@visitor:example.org'))).toBe(false);
  expect(wakes(replacement)).toBe(true);
  root.makeReplaced(replacement);
  expect(ignored()).toBe(false);
  root.makeReplaced(edit(threadRootId, 140, { 'm.mentions': {} }));
  expect(wakes(replacement)).toBe(false);
  expect(ignored()).toBe(true);
});

it('wakes a detached standalone thread for a bundled root edit that adds a mention', async () => {
  const { room, scope } = setup();
  const detachedId = '$detached-shed';
  const root = message(detachedId, 50);
  root.setUnsigned({ 'm.relations': { 'm.replace': edit(detachedId, 130, mention).event } });
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  vi.spyOn(room.client, 'createMessagesRequest').mockResolvedValueOnce({
    start: 'edge',
    chunk: [root.event as IEvent],
  });
  await loadRoomStandaloneRoots({
    room,
    sessionId: 'thread-ignore-wake-test',
    signal: new AbortController().signal,
  });

  expect(room.findEventById(detachedId)?.getId()).toBe(detachedId);
  expect(room.getTimelineForEvent(detachedId)).toBeNull();
  expect(room.getThread(detachedId)).toBeNull();
  expect(isThreadCurrentlyIgnored({ ...scope, threadRootId: detachedId })).toBe(false);
});

it('keeps an original direct mention at its original time rather than waking on a typo edit', () => {
  const { room, wakes } = setup();
  const target = reply('$old-reply', 80, mention);
  room.getUnfilteredTimelineSet().addLiveEvent(target, { addToState: false });
  const replacement = edit('$old-reply', 140, { ...mention, body: 'Water the seedlings twice' });
  expect(getThreadIgnoreEventRootId(room, replacement)).toBe(threadRootId);
  expect(wakes(replacement)).toBe(false);
  target.makeReplaced(edit('$old-reply', 130, { 'm.mentions': {} }));
  expect(wakes(replacement)).toBe(false);
  target.makeReplaced(replacement);
  expect(wakes(target)).toBe(false);
});

it('does not wake on a typo when a known edit already added the mention before the watermark', async () => {
  const { room, root, wakes, ignored } = setup();
  const older = edit(threadRootId, 90, mention);
  await room.relations.aggregateChildEvent(older, room.getUnfilteredTimelineSet(), root);
  const typo = edit(threadRootId, 130, { ...mention, body: 'Water the seedlings twice' });
  expect(wakes(typo)).toBe(false);
  root.makeReplaced(typo);
  expect(ignored()).toBe(true);
});

it('wakes on the current user’s pending or confirmed reply, but not their root, title, failed send, or reaction', () => {
  const { room, wakes, ignored } = setup();
  const pending = reply('~garden:send', 80, {}, userId);
  pending.status = EventStatus.SENDING;
  trackPendingThreadEvent(pending, room);
  expect(wakes(pending)).toBe(true);
  expect(ignored()).toBe(false);
  pending.status = EventStatus.NOT_SENT;
  expect(wakes(pending)).toBe(false);
  expect(ignored()).toBe(true);
  expect(wakes(reply('$sent', 105, {}, userId))).toBe(true);
  expect(wakes(message(threadRootId, 105, {}, userId))).toBe(false);
  expect(
    wakes(
      reply(
        '$title',
        105,
        { msgtype: 'm.notice', 'io.mindroom.thread_summary': true, ...mention },
        userId
      )
    )
  ).toBe(false);
  const reaction: Partial<IEvent> = {
    ...reply('$reaction', 105, mention, userId).event,
    type: EventType.Reaction,
  };
  expect(wakes(new MatrixEvent(reaction))).toBe(false);
});

describe.each(['m.poll', 'org.matrix.msc3381.poll'] as const)('%s events', (prefix) => {
  const type = `${prefix}.start` as const;
  const content = buildPollStartContent(draft, type);

  it('wakes for the viewer’s pending poll start even before the watermark', () => {
    const { room, wakes, ignored } = setup();
    const pending = pollReply({ type, content, event_id: '~garden:poll', origin_server_ts: 80 });
    pending.status = EventStatus.SENDING;
    trackPendingThreadEvent(pending, room);
    expect(wakes(pending)).toBe(true);
    expect(ignored()).toBe(false);
  });

  it('wakes for the viewer’s confirmed poll start after the watermark', () => {
    const { wakes } = setup();
    expect(wakes(pollReply({ type, content }))).toBe(true);
  });

  it.each(['response', 'end'])('does not wake for a threaded poll %s', (kind) => {
    const { wakes } = setup();
    expect(wakes(pollReply({ type: `${prefix}.${kind}` }))).toBe(false);
  });

  it('handles direct mentions in polls with or without a body fallback', () => {
    const { wakes } = setup();
    const { body, ...bodyless } = content;
    const wakesForContent = (pollContent: IEvent['content']) =>
      wakes(pollReply({ type, sender: author, content: pollContent }));
    expect(wakesForContent(bodyless)).toBe(false);
    expect(wakesForContent({ ...bodyless, ...mention })).toBe(true);
    expect(wakesForContent({ ...content, body: `${body}\nAsk ${userId}` })).toBe(true);
  });

  it('wakes for a same-type poll edit that adds a mention', () => {
    const { room, wakes } = setup();
    const target = pollReply({ type, content, sender: author, origin_server_ts: 80 });
    room.getUnfilteredTimelineSet().addLiveEvent(target, { addToState: false });
    const replacement = buildPollEditContent(type, '$poll', draft);
    const rawEdit = {
      ...target.event,
      event_id: '$poll-edit',
      origin_server_ts: 130,
      content: { ...replacement, 'm.new_content': { ...replacement['m.new_content'], ...mention } },
    };
    expect(wakes(new MatrixEvent({ ...rawEdit, type: EventType.RoomMessage }))).toBe(false);
    expect(wakes(new MatrixEvent(rawEdit))).toBe(true);
  });
});

it('uses an unopened bundled reply or the cold record as reply evidence without consulting unread counts', () => {
  const root = message(threadRootId, 50);
  const { room, ignored, scope } = setup(root);
  const bundled = reply('$bundled-reply', 120, mention);
  root.setUnsigned({
    'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': bundled.event } },
  });
  expect(ignored()).toBe(false);
  root.setUnsigned({});
  const record = buildThreadRecord({
    room,
    threadRootId,
    currentUserId: userId,
    history: {
      reply: { eventId: '$cached', ts: 121, text: 'I checked the bulbs', senderId: userId },
    },
  });
  expect(isThreadCurrentlyIgnored({ ...scope, record })).toBe(false);
  const unreadOnly = {
    ...record,
    presentation: { ...record.presentation, lastSenderId: author },
    status: { ...record.status, isUnread: true },
  };
  expect(isThreadCurrentlyIgnored({ ...scope, record: unreadOnly })).toBe(true);
});

it.each([
  [105, 110],
  [120, 120],
])(
  'takes the latest confirmed time instead of a pending local timestamp (bound %i, watermark %i)',
  (newestTs, expectedWatermark) => {
    const { room, root } = setup();
    root.makeReplaced(edit(threadRootId, 90, {}));
    const pending = reply('~garden:pending', 9999, {}, userId);
    pending.status = EventStatus.SENT;
    trackPendingThreadEvent(pending, room);
    const record = buildThreadRecord({
      room,
      threadRootId,
      currentUserId: userId,
      history: { activity: 9999, reply: { eventId: '$cached', ts: 110, text: 'Checked' } },
      eventBounds: { newestTs },
    });
    expect(computeThreadIgnoreWatermarkTs({ room, threadRootId, now: 8000 })).toEqual({
      ignored_at: 8000,
      watermark_ts: 90,
    });
    expect(computeThreadIgnoreWatermarkTs({ room, threadRootId, record, now: 8000 })).toEqual({
      ignored_at: 8000,
      watermark_ts: expectedWatermark,
    });
    expect(computeThreadIgnoreWatermarkTs({ room, threadRootId: '$missing', now: 8000 })).toEqual({
      ignored_at: 8000,
      watermark_ts: 8000,
    });
  }
);
