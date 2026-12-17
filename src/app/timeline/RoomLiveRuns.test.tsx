// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ClientEvent, createClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { getRenderableEvents } from '../event-store/timeline/roomTimelineEvents';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../matrix/protocol/activeRunsContract';
import { LIVE_FRAME_EVENT_TYPE } from '../matrix/protocol/liveFrame';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { STREAM_IDLE_LIMIT_MS } from '../messages/replyTiming';
import { bindLiveReplyFrames } from '../messages/live/bindLiveReplyFrames';
import { roomQuietNotices } from './membershipFolds';
import { SilentRunLiveCard } from './SilentRunLiveCard';

const ROOM = '!room:example.org';
const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_fixture:example.org';
const notice = {
  msgtype: 'm.notice',
  body: 'Thinking...',
  'io.mindroom.stream_status': 'pending',
  'io.mindroom.quiet_progress': true,
  'io.mindroom.suppress_push': true,
};

const fixture = (threadId?: string) => {
  trustAgentsOfViewer(VIEWER);
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: VIEWER,
    store: new MemoryStore(),
  });
  const room = new Room(ROOM, mx, VIEWER, { timelineSupport: true });
  mx.store.storeRoom(room);
  const event = (type: string, id: string, content: object, offset = 0) =>
    new MatrixEvent({
      type,
      event_id: id,
      room_id: ROOM,
      sender: AGENT,
      origin_server_ts: Date.now() + offset,
      content,
    });
  const parent = event('m.room.message', '$quiet', {
    ...notice,
    ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
  });
  const checkpoint = (body: string, offset = 10) => {
    const content = { ...notice, body, 'io.mindroom.stream_status': 'streaming' };
    return event(
      'm.room.message',
      '$edit',
      {
        ...content,
        body: `* ${body}`,
        'm.new_content': content,
        'm.relates_to': { rel_type: 'm.replace', event_id: '$quiet' },
      },
      offset
    );
  };
  const cards = () => {
    const events = getRenderableEvents(
      getLinkedTimelines(room.getLiveTimeline()),
      room,
      undefined,
      new Set(),
      false,
      false,
      false
    );
    const placed = threadId ? [parent] : roomQuietNotices(room, events);
    return (
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={{}}>
          {placed.map((item) => (
            <SilentRunLiveCard key={item.getId()} room={room} event={item} />
          ))}
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
  };
  return { mx, room, event, parent, checkpoint, cards };
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('opens room-mode quiet progress from ordinary sync history without a lease or frames', async () => {
  const { room, parent, checkpoint, cards } = fixture();
  await room.addLiveEvents([parent, checkpoint('The latest checkpoint')], { addToState: false });
  render(cards());
  const working = screen.getByRole('button', { name: /working/i });
  expect(screen.queryByText('The latest checkpoint')).toBeNull();
  fireEvent.click(working);
  expect(screen.getByText('The latest checkpoint')).toBeTruthy();
});

it('does not invent a room row across a limited sync without the parent; normal history restores it', async () => {
  const { mx, room, parent, checkpoint, cards } = fixture();
  const fetchParent = vi
    .spyOn(mx, 'fetchRoomEvent')
    .mockRejectedValue(new Error('Unexpected parent lookup'));
  await room.addLiveEvents([parent], { addToState: false });
  room.resetLiveTimeline('gap', 'forward');
  const edit = checkpoint('Post-gap checkpoint');
  await room.addLiveEvents([edit], { addToState: false });
  const view = render(cards());
  expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  expect(fetchParent).not.toHaveBeenCalled();

  const timeline = room.getLiveTimeline();
  room.getUnfilteredTimelineSet().addEventsToTimeline([parent], true, false, timeline, 'back');
  view.rerender(cards());
  fireEvent.click(screen.getByRole('button', { name: /working/i }));
  expect(screen.getByText('Post-gap checkpoint')).toBeTruthy();
});

it('shows live frames only in expanded Working and retires the disclosure on ordinary redaction', async () => {
  const { mx, room, event, parent, cards } = fixture();
  const stopFrames = bindLiveReplyFrames(mx);
  try {
    await room.addLiveEvents([parent], { addToState: false });
    const view = render(cards());
    const frame = event(LIVE_FRAME_EVENT_TYPE, '$frame', {
      v: 1,
      reply: '$quiet',
      sid: '1761858000123-0a1b2c3d',
      seq: 0,
      snapshot: { md: 'Frame draft', reasoning: '', tools: [], status: 'streaming', activity: '' },
    });
    await act(async () => {
      mx.emit(ClientEvent.Event, frame);
    });
    expect(screen.queryByText('Frame draft')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /working/i }));
    expect(await screen.findByText('Frame draft')).toBeTruthy();

    room.currentState.setStateEvents([
      new MatrixEvent({
        ...event('m.room.create', '$create', { room_version: '11' }).event,
        state_key: '',
      }),
    ]);
    const map = mx.getEventMapper();
    const raw = event('m.room.redaction', '$retire', { redacts: '$quiet' });
    const forbidden = map({
      ...raw.event,
      event_id: '$forbidden',
      sender: '@visitor:elsewhere.org',
      content: { ...raw.getWireContent() },
    });
    await room.addLiveEvents([forbidden], { addToState: false });
    expect(parent.isRedacted()).toBe(false);
    await room.addLiveEvents([map(raw.event)], { addToState: false });
    expect(parent.isRedacted()).toBe(true);
    view.rerender(cards());
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
    expect(screen.queryByText('Frame draft')).toBeNull();
  } finally {
    stopFrames();
  }
});

it('stops abandoned progress after the newest durable checkpoint ages out, including on reload', async () => {
  vi.useFakeTimers();
  const { room, parent, checkpoint, cards } = fixture();
  const edit = checkpoint('Latest draft', STREAM_IDLE_LIMIT_MS - 60_000);
  await room.addLiveEvents([parent, edit], { addToState: false });
  vi.setSystemTime(parent.getTs() + STREAM_IDLE_LIMIT_MS + 1);
  const view = render(cards());
  fireEvent.click(screen.getByRole('button', { name: /working/i }));
  expect(screen.getByText('Latest draft')).toBeTruthy();

  // An already-mounted disclosure ages out on the existing shared clock, without a sync update.
  vi.setSystemTime(edit.getTs() + STREAM_IDLE_LIMIT_MS);
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  expect(screen.queryByText('Latest draft')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);

  view.unmount();
  render(cards());
  expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  expect(screen.getByText(/interrupted/i)).toBeTruthy();
});

it.each([undefined, '$thread'])(
  'keeps old progress live only with a matching unexpired lease (thread: %s)',
  async (threadId) => {
    vi.useFakeTimers();
    const { room, parent, cards, event } = fixture(threadId);
    if (!threadId) await room.addLiveEvents([parent], { addToState: false });
    vi.setSystemTime(parent.getTs() + STREAM_IDLE_LIMIT_MS + 1);
    const lease = (thread_id: string | null, sender = AGENT) =>
      new MatrixEvent({
        ...event(MINDROOM_ACTIVE_RUNS_EVENT, `$lease-${sender}-${thread_id}`, {
          version: 1,
          updated_at: Date.now(),
          ttl_ms: 30_000,
          threads: [{ thread_id }],
        }).event,
        state_key: sender,
        sender,
      });
    await room.addLiveEvents(
      [
        lease(threadId ? null : '$other-thread'),
        lease(threadId ?? null, '@mindroom_other:example.org'),
      ],
      {
        addToState: true,
      }
    );
    render(cards());
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
    await act(async () => room.addLiveEvents([lease(threadId ?? null)], { addToState: true }));
    expect(screen.getByRole('button', { name: /working/i })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(30_001));
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  }
);

it.each(['leave', 'ban'])(
  'drops Working when the sender membership changes to %s',
  async (membership) => {
    vi.useFakeTimers();
    const { room, parent, cards, event } = fixture();
    await room.addLiveEvents([parent], { addToState: false });
    render(cards());
    expect(screen.getByRole('button', { name: /working/i })).toBeTruthy();
    await act(async () =>
      room.addLiveEvents(
        [
          new MatrixEvent({
            ...event('m.room.member', '$left', { membership }).event,
            state_key: AGENT,
          }),
        ],
        { addToState: true }
      )
    );
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  }
);
