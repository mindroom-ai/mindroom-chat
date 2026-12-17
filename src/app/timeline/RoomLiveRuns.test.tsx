// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  Room,
  SyncState,
  type EventTimeline,
  type IEvent,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { getRenderableEvents } from '../event-store/timeline/roomTimelineEvents';
import { STARTUP_SYNC_TIMELINE_LIMIT } from '../matrix/client/clientSyncPolicy';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../matrix/protocol/activeRunsContract';
import { LIVE_FRAME_EVENT_TYPE } from '../matrix/protocol/liveFrame';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { bindLiveReplyFrames } from '../messages/live/bindLiveReplyFrames';
import { getLiveReplyStore } from '../messages/live/liveReplyStore';
import { SilentRunLiveCard } from './SilentRunLiveCard';
import { useRunningSilentRuns } from './silentRunPresentation';

function RoomLiveRuns({ room, events }: { room: Room; events: MatrixEvent[] }) {
  return useRunningSilentRuns(room, events, null).map((run) => (
    <SilentRunLiveCard key={run.id} room={room} run={run} />
  ));
}

const ROOM = '!room:example.org';
const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_fixture:example.org';
const RUN = SILENT_SCHEDULE_RUN_EVENT_TYPE;
const fixture = ({ lease = true } = {}) => {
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
  const parent = event(RUN, '$parent', {
    'io.mindroom.silent_scheduled': true,
    'io.mindroom.suppress_push': true,
    'io.mindroom.scheduled_run': {
      version: 1,
      outcome: 'running',
      task_id: 'sample',
      trigger_event_id: '$trigger',
      agent_name: 'fixture',
      started_at_ms: Date.now(),
    },
    'io.mindroom.stream_status': 'streaming',
    msgtype: 'm.text',
    body: 'Sample progress',
  });
  const working = (alsoThread?: string) => {
    const state = event(MINDROOM_ACTIVE_RUNS_EVENT, '$working', {
      version: 1,
      updated_at: Date.now(),
      threads: [{ thread_id: null }, ...(alsoThread ? [{ thread_id: alsoThread }] : [])],
    });
    room.currentState.setStateEvents([new MatrixEvent({ ...state.event, state_key: AGENT })]);
  };
  if (lease) working();
  const renderCards = (timeline: EventTimeline = room.getLiveTimeline()) => {
    const events = getRenderableEvents([timeline], room, undefined, new Set(), false, false, false);
    return render(
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={{}}>
          <RoomLiveRuns room={room} events={events} />
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
  };
  return { mx, room, event, parent, working, renderCards };
};

afterEach(cleanup);

it('opens room-mode quiet progress from ordinary sync history without a lease or frames', async () => {
  const { room, event, renderCards } = fixture({ lease: false });
  const notice = {
    msgtype: 'm.notice',
    body: 'Thinking...',
    'io.mindroom.stream_status': 'pending',
    'io.mindroom.quiet_progress': true,
    'io.mindroom.suppress_push': true,
  };
  const parent = event('m.room.message', '$quiet', notice);
  const newContent = { ...notice, body: 'The latest checkpoint', 'io.mindroom.stream_status': 'streaming' };
  const edit = event('m.room.message', '$edit', {
    ...newContent,
    body: '* The latest checkpoint',
    'm.new_content': newContent,
    'm.relates_to': { rel_type: 'm.replace', event_id: '$quiet' },
  }, 10);
  await room.addLiveEvents([parent, edit], { addToState: false });
  renderCards();
  const working = screen.getByRole('button', { name: /working/i });
  expect(screen.queryByText('The latest checkpoint')).toBeNull();
  fireEvent.click(working);
  expect(screen.getByText('The latest checkpoint')).toBeTruthy();
});

it.each([true, false])(
  'retires a live-linked room run on a content-only redaction by its sender (room open: %s)',
  async (open) => {
    const { mx, room, event, parent, renderCards } = fixture({ lease: false });
    const visitor = '@visitor:elsewhere.org';
    const state = (type: string, id: string, stateKey: string, content: object) =>
      new MatrixEvent({ ...event(type, id, content).event, state_key: stateKey });
    room.currentState.setStateEvents([
      state('m.room.create', '$create', '', { room_version: '11' }),
      state('m.room.member', '$agent-joined', AGENT, { membership: 'join' }),
      state('m.room.member', '$visitor-joined', visitor, { membership: 'join' }),
      state('m.room.power_levels', '$levels', '', {
        events: { [MINDROOM_ACTIVE_RUNS_EVENT]: 50 },
      }),
    ]);
    vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
    vi.spyOn(mx, 'getSyncStateData').mockReturnValue({ fromCache: false });
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    await room.addLiveEvents([parent], { addToState: false });
    const view = renderCards();
    const button = await screen.findByRole('button', { name: /working/i });

    const redact = (id: string, sender: string) =>
      act(async () => {
        const redaction = new MatrixEvent({
          ...event('m.room.redaction', id, { redacts: '$parent' }).event,
          sender,
        });
        await room.addLiveEvents([redaction], { addToState: false });
        mx.emit(ClientEvent.Event, redaction);
      });
    await redact('$denied-redaction', visitor);
    expect(parent.isRedacted()).toBe(false);
    expect(screen.getByRole('button', { name: /working/i })).toBe(button);

    if (!open) view.unmount();
    await redact('$retirement', AGENT);
    expect(parent.isRedacted()).toBe(true);
    if (!open) renderCards();
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  }
);

it.each([false, true])(
  'recovers the Compact Working card without placing its parent in history (disconnected: %s)',
  async (disconnected) => {
    const { mx, room, event, parent, working, renderCards } = fixture();
    const previous = disconnected ? room.getLiveTimeline() : undefined;
    if (previous) {
      await room.addLiveEvents([parent], { addToState: false });
      room.resetLiveTimeline('back', 'forward');
      working();
      const timelineSet = room.getUnfilteredTimelineSet();
      expect(timelineSet.getTimelineForEvent('$parent')).toBe(previous);
      expect(timelineSet.isTimelineInLiveChain(previous)).toBe(false);
    }
    const edit = event(
      RUN,
      '$checkpoint',
      {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$parent' },
        'm.new_content': { ...parent.getContent(), body: 'Recovered sample' },
      },
      10
    );
    const fetchEvent = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(parent.event);
    const messages = Array.from({ length: STARTUP_SYNC_TIMELINE_LIMIT - 1 }, (_, i) =>
      event('m.room.message', `$message-${i}`, { msgtype: 'm.text', body: 'Regular message' })
    );
    await room.addLiveEvents([edit, ...messages], { addToState: false });
    expect(room.getLiveTimeline().getEvents()[0]).toBe(edit);
    expect(room.findTimelineEventById('$parent')).toBe(disconnected ? parent : undefined);
    fetchEvent.mockClear();
    room.getUnfilteredTimelineSet().addLiveEvent(
      new MatrixEvent({
        ...edit.event,
        event_id: '$untrusted-checkpoint',
        sender: '@someone:example.org',
        content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$untrusted-parent' } },
      }),
      { addToState: false }
    );
    vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new Error('Checkpoint repair unavailable'));
    renderCards(previous);
    const pill = await screen.findByRole('button', { name: /working/i });
    fireEvent.click(pill);
    expect(await screen.findByText('Recovered sample')).toBeTruthy();
    act(() => working('$other-thread'));
    expect(screen.getByRole('button', { name: /working/i })).toBe(pill);
    expect(fetchEvent).toHaveBeenCalledTimes(1);
    expect(room.findTimelineEventById('$parent')).toBe(disconnected ? parent : undefined);

    fetchEvent.mockResolvedValue({
      ...parent.event,
      content: {},
      unsigned: { redacted_because: { type: 'm.room.redaction' } },
    } as IEvent);
    await act(async () => {
      mx.emit(ClientEvent.Event, event('m.room.redaction', '$redaction', { redacts: '$parent' }));
    });
    expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
  }
);

it.each([false, true])(
  'recovers a pre-mount unplaced room checkpoint from sync (cached: %s) only before its gap',
  async (fromCache) => {
    const { mx, room, event, parent, working, renderCards } = fixture();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const sync = vi.spyOn(mx, 'getSyncStateData').mockReturnValue({ fromCache });
    const stopEdits = keepSyncedEdits(mx);
    const fetchParent = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(parent.event);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const checkpoint = (id: string, offset: number) =>
      event(
        RUN,
        id,
        {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$parent' },
          'm.new_content': { ...parent.getContent(), body: 'Retained text must not render' },
        },
        offset
      );
    const receive = async (edit: MatrixEvent, cached: boolean) => {
      await room.addLiveEvents([edit], { fromCache: cached, addToState: false });
      expect(room.findTimelineEventById('$parent')).toBeUndefined();
      expect(room.findTimelineEventById(edit.getId()!)).toBeUndefined();
      mx.emit(ClientEvent.Event, edit);
    };
    try {
      const edit = checkpoint('$before-gap', 10);
      await receive(edit, fromCache);
      const routingReads = fetchParent.mock.calls.length;
      const view = renderCards();
      if (fromCache) {
        expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
        expect(fetchParent).toHaveBeenCalledTimes(routingReads);
        act(() => {
          sync.mockReturnValue({ fromCache: false });
          mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared, { fromCache: false });
        });
      }
      fireEvent.click(await screen.findByRole('button', { name: /working/i }));
      expect(screen.getByText('Sample progress')).toBeTruthy();
      expect(screen.queryByText('Retained text must not render')).toBeNull();
      expect(fetchParent).toHaveBeenCalledTimes(routingReads + 1);

      act(() => {
        room.resetLiveTimeline('gap', null);
        working();
        mx.emit(MatrixEventEvent.Decrypted, edit, undefined);
      });
      view.unmount();
      renderCards();
      await act(async () => {});
      expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
      expect(fetchParent).toHaveBeenCalledTimes(routingReads + 1);

      await act(() => receive(checkpoint('$after-gap', 20), false));
      expect(await screen.findByRole('button', { name: /working/i })).toBeTruthy();
    } finally {
      stopEdits();
    }
  }
);

it('reads at most the newest distinct eligible missing parents and removes an evicted card', async () => {
  const { mx, room, event, parent, renderCards } = fixture();
  const cap = STARTUP_SYNC_TIMELINE_LIMIT;
  const ids = Array.from({ length: cap + 1 }, (_, i) => `$missing-${i}`);
  const checkpoint = (target: string, id: string, offset: number) =>
    event(RUN, id, { 'm.relates_to': { rel_type: 'm.replace', event_id: target } }, offset);
  await room.addLiveEvents(
    [
      ...ids.map((id, i) => checkpoint(id, `${id}-edit`, i)),
      checkpoint(ids[cap]!, '$duplicate', cap + 1),
    ],
    { addToState: false }
  );
  const pending = new Promise<IEvent>(() => undefined);
  const fetchEvent = vi
    .spyOn(mx, 'fetchRoomEvent')
    .mockImplementation((_room, id) =>
      id === ids[1] ? Promise.resolve({ ...parent.event, event_id: id }) : pending
    );
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  renderCards();
  expect(fetchEvent.mock.calls.map(([, id]) => id)).toEqual(ids.slice(1).reverse());
  expect(await screen.findByRole('button', { name: /working/i })).toBeTruthy();

  fetchEvent.mockRejectedValueOnce(new Error('Unavailable'));
  const arrival = checkpoint('$new-parent', '$new-checkpoint', cap + 2);
  await act(async () => {
    await room.addLiveEvents([arrival], { addToState: false });
    mx.emit(ClientEvent.Event, arrival);
  });
  expect(fetchEvent).toHaveBeenCalledTimes(cap + 1);
  expect(screen.queryByRole('button', { name: /working/i })).toBeNull();
});

it('withholds a detached checkpoint when a redaction cannot be revalidated', async () => {
  const { mx, room, event, parent, renderCards } = fixture();
  await room.addLiveEvents([parent], { addToState: false });
  const edit = event(
    RUN,
    '$checkpoint',
    {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$parent' },
      'm.new_content': { ...parent.getContent(), body: 'Detached sample' },
    },
    10
  );
  const repair = vi
    .spyOn(mx, 'fetchRelations')
    .mockResolvedValue({ chunk: [edit.event as IEvent] });
  renderCards();
  fireEvent.click(await screen.findByRole('button', { name: /working/i }));
  expect(await screen.findByText('Detached sample')).toBeTruthy();
  repair.mockRejectedValueOnce(new Error('Unavailable'));
  await act(async () => {
    mx.emit(ClientEvent.Event, event('m.room.redaction', '$redaction', { redacts: '$checkpoint' }));
  });
  expect(screen.queryByText('Detached sample')).toBeNull();
  expect(screen.getByText('Sample progress')).toBeTruthy();
  expect(room.findEventById('$checkpoint')).toBeUndefined();
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
  });
  expect(await screen.findByText('Detached sample')).toBeTruthy();
});

it('ignores a stored snapshot and its deltas when first opened after a gap', async () => {
  const { mx, room, event, parent, working, renderCards } = fixture();
  const stopFrames = bindLiveReplyFrames(mx);
  const frame = (seq: number, docs: object) =>
    mx.emit(
      ClientEvent.Event,
      event(LIVE_FRAME_EVENT_TYPE, `$frame-${seq}`, {
        v: 1,
        reply: '$parent',
        sid: '1761858000123-0a1b2c3d',
        seq,
        ...docs,
      })
    );
  const snapshot = (md: string) => ({
    snapshot: { md, reasoning: '', tools: [], status: 'streaming', activity: '' },
  });
  try {
    const preGap = 'Sample progress with pre-gap text';
    frame(0, snapshot(preGap));
    const store = getLiveReplyStore(mx);
    await waitFor(() => expect(store.get(ROOM, '$parent')?.docs.md).toBe(preGap));
    room.resetLiveTimeline('gap', null);
    working();
    await room.addLiveEvents([parent], { addToState: false });
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    renderCards();
    fireEvent.click(await screen.findByRole('button', { name: /working/i }));
    expect(screen.getByText('Sample progress')).toBeTruthy();
    await act(async () => {
      frame(1, { delta: { md: { at: preGap.length, del: 0, ins: '!', len: preGap.length + 1 } } });
    });
    expect(store.get(ROOM, '$parent')?.docs.md).toBe(`${preGap}!`);
    expect(screen.getByText('Sample progress')).toBeTruthy();
    await act(async () => {
      frame(2, snapshot('Post-gap live progress'));
    });
    expect(screen.getByText('Post-gap live progress')).toBeTruthy();
  } finally {
    cleanup();
    stopFrames();
  }
});
