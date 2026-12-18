// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  Direction,
  EventType,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
} from 'matrix-js-sdk';
import { Activity, type ReactNode } from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  observeThreadLinks,
  threadLinkIndex,
} from '../../event-store/thread-links/threadLinkIndex';
import { loadRoomStandaloneRoots } from '../../event-store/threads/roomStandaloneRoots';
import {
  clearThreadSummarySharedState,
  storeThreadSummaryInState,
} from '../../event-store/threads/threadSummaryState';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { allRoomsAtom } from '../../matrix/state/roomList';
import '../../ui/__tests__/kitSetup';
import { deferred } from '../open/test-utils/deferred';
import { LinkedThreadsChip } from './LinkedThreadsChip';
import { ThreadLinkPicker } from './ThreadLinkPicker';

const SESSION = 'thread-link-surfaces';
const ME = '@me:example.org';
const AUTHOR = '@author:example.org';
const ROOM = '!room:example.org';
const marker = (
  threadId: string,
  peerThreadId: string,
  { roomId = ROOM, peerRoomId = ROOM, pair = 'b' } = {}
): IEvent => ({
  room_id: roomId,
  sender: ME,
  event_id: `$link${threadId}${pair}`,
  origin_server_ts: 1,
  unsigned: {},
  type: MINDROOM_THREAD_LINK,
  content: linkRecordContent({
    op: 'link',
    id: pair.repeat(64),
    threadId,
    peerRoomId,
    peerThreadId,
  }),
});
const cachedRoot = vi.hoisted(() => vi.fn());
const navigateRoomThread = vi.hoisted(() => vi.fn());
vi.mock('../../event-store/sdk/cachedThreadRoots', () => ({ useCachedThreadRoot: cachedRoot }));
vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'thread-link-surfaces' }),
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoomThread }),
}));

afterEach(() => {
  clearThreadSummarySharedState(SESSION);
  cachedRoot.mockReset();
  navigateRoomThread.mockClear();
});

function setup() {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const room = new Room(ROOM, mx, ME);
  room.updateMyMembership(KnownMembership.Join);
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: '$member',
      type: EventType.RoomMember,
      sender: ME,
      state_key: ME,
      content: { membership: KnownMembership.Join },
    }),
  ]);
  mx.store.storeRoom(room);
  const unreadNetwork = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM] });
  const root = (id: string, ts: number, sender = ME) =>
    new MatrixEvent({
      event_id: id,
      room_id: ROOM,
      sender,
      origin_server_ts: ts,
      type: EventType.RoomMessage,
      content: { msgtype: 'm.text', body: 'Raw message excerpt' },
    });
  const append = (event: MatrixEvent) =>
    room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const title = (id: string, summaryText: string) =>
    storeThreadSummaryInState(SESSION, ROOM, id, { summaryText, isManual: true, generatedTs: 1 });
  const ignoreAuthor = () => {
    const event = new MatrixEvent({
      type: EventType.IgnoredUserList,
      content: { ignored_users: { [AUTHOR]: {} } },
    });
    act(() => {
      mx.store.storeAccountDataEvents([event]);
      mx.emit(ClientEvent.AccountData, event);
    });
  };
  const show = (child: ReactNode) =>
    render(child, {
      wrapper: ({ children }) => (
        <Provider store={store}>
          <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
        </Provider>
      ),
    });
  return { mx, room, unreadNetwork, root, append, title, ignoreAuthor, show };
}

it('searches live-only standalone roots outside the first 80 without fetching history', () => {
  const { room, root, append, title, show, ignoreAuthor, unreadNetwork } = setup();
  append(root('$old', 1, AUTHOR));
  title('$old', 'The only exact match');
  for (let i = 0; i < 81; i += 1) append(root(`$recent-${i}`, i + 2));
  expect(room.getThread('$old')).toBeNull();
  expect(room.getKnownEvent('$old')).toBeUndefined();
  const close = vi.fn();
  show(<ThreadLinkPicker room={room} threadId="$source" discover={false} onClose={close} />);
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(80);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'The only exact match' } });
  expect(screen.getByRole('menuitemradio', { name: /The only exact match/ })).toBeTruthy();
  ignoreAuthor();
  expect(screen.queryByRole('menuitemradio', { name: /The only exact match/ })).toBeNull();
  expect(unreadNetwork).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(close).toHaveBeenCalledExactlyOnceWith();
});

it('distinguishes same-room picker options with identical saved titles by their root time', () => {
  const { room, root, append, title, show } = setup();
  append(root('$first', 1_000));
  append(root('$second', 2_000));
  append(new MatrixEvent({ ...root('$foreign', 3_000).event, room_id: '!other:example.org' }));
  for (const id of ['$first', '$second']) title(id, 'Shared title');
  title('$foreign', 'Wrong room');
  show(<ThreadLinkPicker room={room} threadId="$source" discover={false} onClose={vi.fn()} />);
  const options = screen.getAllByRole('menuitemradio', { name: /Shared title/ });
  expect(options).toHaveLength(2);
  expect(options[0]?.textContent).not.toBe(options[1]?.textContent);
  expect(screen.queryByRole('menuitemradio', { name: /Wrong room/ })).toBeNull();
});

it('reenables the picker when Activity reopens after aborting a pending lookup', async () => {
  const { mx, room, show } = setup();
  const pending = deferred<Partial<IEvent>>();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValueOnce(pending.promise);
  const close = vi.fn();
  const tree = (mode: 'hidden' | 'visible') => (
    <Activity mode={mode}>
      <ThreadLinkPicker room={room} threadId="$source" discover={false} onClose={close} />
    </Activity>
  );
  const view = show(tree('visible'));
  const link = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Link thread' });
  fireEvent.change(screen.getByRole('textbox', { name: 'Or paste a thread link' }), {
    target: { value: `https://matrix.to/#/${ROOM}/$target` },
  });
  fireEvent.click(link());
  expect(link().disabled).toBe(true);
  view.rerender(tree('hidden'));
  expect(fetch.mock.calls[0]?.[2]?.abortSignal?.aborted).toBe(true);
  await act(async () => pending.reject(new Error('Offline')));
  view.rerender(tree('visible'));
  expect(link().disabled).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it('refreshes an open picker for live decryption and standalone catalog publication', async () => {
  const { mx, room, root, append, title, show } = setup();
  const live = new MatrixEvent({ ...root('$live', 2).event, type: EventType.RoomMessageEncrypted });
  append(live);
  title('$live', 'Live choice');
  const raw: IEvent = {
    event_id: '$catalog',
    origin_server_ts: 1,
    room_id: ROOM,
    sender: AUTHOR,
    type: EventType.RoomMessage,
    content: { msgtype: 'm.text', body: 'Catalog choice' },
    unsigned: {},
  };
  // Already known, so cataloging it won't emit KnownEventsChanged.
  room.addKnownEvent(new MatrixEvent(raw));
  title('$catalog', 'Catalog choice');
  show(<ThreadLinkPicker room={room} threadId="$source" discover={false} onClose={vi.fn()} />);
  expect(screen.queryAllByRole('menuitemradio')).toEqual([]);
  act(() => {
    live['setClearData']({ clearEvent: { type: EventType.RoomMessage, content: raw.content } });
    mx.emit(MatrixEventEvent.Decrypted, live);
  });
  expect(screen.getByRole('menuitemradio', { name: /Live choice/ })).toBeTruthy();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ start: 'edge', chunk: [raw] });
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
    mx.emit(ClientEvent.DeleteRoom, ROOM);
  });
  await act(() => loadRoomStandaloneRoots({ room, sessionId: SESSION, signal: lifetime.signal }));
  expect(screen.getByRole('menuitemradio', { name: /Catalog choice/ })).toBeTruthy();
});

it('recovers historical links after live sync resumes without reopening the cached thread', async () => {
  const { mx, room, root, show, unreadNetwork } = setup();
  cachedRoot.mockReturnValue(root('$source', 1));
  unreadNetwork
    .mockRejectedValueOnce(new Error('Offline'))
    .mockImplementation(async (_room, id) => ({
      chunk: [id === '$source' ? marker('$source', '$target') : marker('$target', '$source')],
    }));
  const view = show(<LinkedThreadsChip room={room} threadId="$source" />);
  expect(screen.queryByRole('button', { name: 'Linked threads (1)' })).toBeNull();
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  expect(await screen.findByRole('button', { name: 'Linked threads (1)' })).toBeTruthy();
  unreadNetwork.mockClear();
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
  });
  view.unmount();
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  expect(unreadNetwork).not.toHaveBeenCalled();
});

it.each(['known', 'new'])('reads a %s peer room joined during sync recovery', async (kind) => {
  const { mx, room, show, unreadNetwork: relations } = setup();
  const peer = new Room('!peer:example.org', mx, ME);
  mx.reEmitter.reEmit(peer, [RoomEvent.MyMembership]);
  if (kind === 'known') {
    peer.updateMyMembership(KnownMembership.Invite);
    mx.store.storeRoom(peer);
  }
  onTestFinished(observeThreadLinks(mx));

  const local = marker('$source', '$target', { peerRoomId: peer.roomId });
  const remote = marker('$target', '$source', { roomId: peer.roomId });
  // Recovery returns the same focus marker, so recording it won't publish an update.
  threadLinkIndex(mx).record(new MatrixEvent(local));
  relations.mockImplementation(async (roomId, id) => ({
    chunk:
      roomId === ROOM && id === '$source'
        ? [local]
        : roomId === peer.roomId && id === '$target'
          ? [remote]
          : [],
  }));
  const sync = vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Reconnecting);
  show(<LinkedThreadsChip room={room} threadId="$source" />);
  const label = { name: 'Linked threads (1)' };
  expect(screen.queryByRole('button', label)).toBeNull();
  act(() => {
    peer.updateMyMembership(KnownMembership.Join);
    if (kind === 'new') {
      // The SDK publishes membership before storing and publishing a new room.
      mx.store.storeRoom(peer);
      mx.emit(ClientEvent.Room, peer);
    }
  });
  expect(relations).not.toHaveBeenCalled();

  sync.mockReturnValue(SyncState.Syncing);
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
  });
  expect(screen.getByRole('button', label)).toBeTruthy();
  expect(relations.mock.calls.map(([roomId, id]) => [roomId, id])).toEqual([
    [ROOM, '$source'],
    [peer.roomId, '$target'],
  ]);
});

it('omits an existing historical pair when opened from a cold overview card', async () => {
  const { mx, room, root, append, title, show, unreadNetwork } = setup();
  append(root('$target', 1));
  title('$target', 'Already linked');
  unreadNetwork.mockImplementation(async (_room, id) => ({
    chunk: [id === '$source' ? marker('$source', '$target') : marker('$target', '$source')],
  }));
  show(<ThreadLinkPicker room={room} threadId="$source" discover onClose={vi.fn()} />);
  await waitFor(() => {
    expect(threadLinkIndex(mx).connections({ roomId: ROOM, threadId: '$source' })).toHaveLength(1);
    expect(screen.queryByRole('menuitemradio', { name: /Already linked/ })).toBeNull();
  });
});

it('reads the focus root only once when cold discovery finds a peer', async () => {
  const { room, show, unreadNetwork: relations } = setup();
  relations.mockImplementation(async (_roomId, id) => ({
    chunk: [id === '$source' ? marker('$source', '$target') : marker('$target', '$source')],
  }));
  show(<LinkedThreadsChip room={room} threadId="$source" />);
  expect(await screen.findByRole('button', { name: 'Linked threads (1)' })).toBeTruthy();
  expect(relations.mock.calls.map(([roomId, id]) => [roomId, id])).toEqual([
    [ROOM, '$source'],
    [ROOM, '$target'],
  ]);
});

it('fetches only the newly declared peer when a live marker arrives in an open thread', async () => {
  const { mx, room, show, unreadNetwork: relations } = setup();
  const other = new Room('!other:example.org', mx, ME);
  other.updateMyMembership(KnownMembership.Join);
  mx.store.storeRoom(other);
  onTestFinished(observeThreadLinks(mx));
  relations.mockImplementation(async (roomId, id) => ({
    chunk:
      roomId === other.roomId && id === '$target' ? [marker('$target', '$source', { roomId })] : [],
  }));
  await act(async () => {
    show(<LinkedThreadsChip room={room} threadId="$source" />);
  });
  expect(relations.mock.calls.map(([, id]) => id)).toEqual(['$source']);
  const local = marker('$source', '$target', { peerRoomId: other.roomId });
  act(() => {
    mx.emit(ClientEvent.Event, new MatrixEvent(local));
  });
  expect(await screen.findByRole('button', { name: 'Linked threads (1)' })).toBeTruthy();
  expect(relations.mock.calls.map(([roomId, id]) => [roomId, id])).toEqual([
    [ROOM, '$source'],
    [other.roomId, '$target'],
  ]);
  // A duplicate declaration doesn't change the peer key or cause another history read.
  await act(async () => {
    mx.emit(ClientEvent.Event, new MatrixEvent({ ...local, event_id: '$duplicate' }));
  });
  expect(relations).toHaveBeenCalledTimes(2);
});

it('distinguishes same-title linked threads in one room by their visible root times', () => {
  const { mx, room, root, append, title, show } = setup();
  for (const [pair, ts] of [
    ['a', 1_000],
    ['b', 2_000],
  ] as const) {
    const target = `$${pair}`;
    append(root(target, ts));
    title(target, 'Shared title');
    for (const [from, to] of [
      ['$source', target],
      [target, '$source'],
    ] as const)
      threadLinkIndex(mx).record(new MatrixEvent(marker(from, to, { pair })));
  }
  show(<LinkedThreadsChip room={room} threadId="$source" />);
  fireEvent.click(screen.getByRole('button', { name: 'Linked threads (2)' }));
  const rows = screen.getAllByRole('button', { name: /^Shared title/ });
  expect(rows).toHaveLength(2);
  expect(rows[0]?.textContent).not.toBe(rows[1]?.textContent);
});

it.each(['live', 'cached', 'unloaded'])(
  'uses a saved destination title with a %s root, but hides it for a known ignored author',
  async (initialRoot) => {
    const { mx, room, root, append, title, show, ignoreAuthor } = setup();
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({});
    const target = root('$target', 1, AUTHOR);
    if (initialRoot === 'cached')
      cachedRoot.mockImplementation((_room, id: string) => (id === '$target' ? target : undefined));
    else if (initialRoot === 'live') append(target);
    title('$target', 'Shared state title');
    for (const [from, to] of [
      ['$source', '$target'],
      ['$target', '$source'],
    ] as const)
      threadLinkIndex(mx).record(new MatrixEvent(marker(from, to)));
    show(<LinkedThreadsChip room={room} threadId="$source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
    const label = await screen.findByRole('button', { name: /^Shared state title/ });
    if (initialRoot === 'unloaded') expect(label.textContent).toBe('Shared state title');
    else expect(label.textContent).toContain(' · ');
    if (initialRoot === 'unloaded') append(target);
    ignoreAuthor();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByText('Shared state title')).toBeNull();
    expect(screen.queryByText('Raw message excerpt')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Untitled thread' }));
    expect(navigateRoomThread).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Thread not found');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Unlink thread' }).disabled).toBe(
      false
    );
  }
);

it.each([
  'forbidden',
  'missing',
  'encrypted',
  'offline',
  'dismissed',
  'unmounted',
  'cached',
  'replies',
  'ignored',
  'ignored with replies',
  'sender ignored with replies',
])('opens a linked destination only when appropriate: %s', async (outcome) => {
  const { mx, room, root, show, ignoreAuthor } = setup();
  for (const [from, to] of [
    ['$source', '$target'],
    ['$target', '$source'],
  ] as const)
    threadLinkIndex(mx).record(new MatrixEvent(marker(from, to)));
  const ignoredRoot = outcome.startsWith('ignored');
  const senderIgnored = outcome === 'sender ignored with replies';
  const target = root('$target', 1, ignoredRoot ? AUTHOR : ME);
  if (outcome === 'cached')
    cachedRoot.mockImplementation((_room, id: string) => (id === '$target' ? target : undefined));
  if (outcome.endsWith('replies')) {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const reply = root('$reply', 2);
    reply.event.content = {
      ...reply.event.content,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$target' },
    };
    room.createThread('$target', undefined, [reply], true, true);
  }
  const pending = deferred<Partial<IEvent>>();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(pending.promise);
  const view = show(<LinkedThreadsChip room={room} threadId="$source" />);
  fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
  fireEvent.click(await screen.findByRole('button', { name: /Untitled thread/ }));
  if (outcome === 'cached') {
    expect(fetch).not.toHaveBeenCalled();
  } else {
    expect(fetch).toHaveBeenCalledOnce();
    const signal = fetch.mock.calls[0]?.[2]?.abortSignal;
    if (outcome === 'dismissed') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    if (outcome === 'unmounted') view.unmount();
    if (outcome === 'dismissed' || outcome === 'unmounted') expect(signal?.aborted).toBe(true);
    if (ignoredRoot) ignoreAuthor();
    await act(async () => {
      if (outcome === 'forbidden' || outcome === 'replies')
        pending.reject(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));
      else if (senderIgnored) pending.reject(new MatrixError({ errcode: 'M_SENDER_IGNORED' }, 404));
      else if (outcome === 'missing')
        pending.reject(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404));
      else if (outcome === 'offline') pending.reject(new Error('Offline'));
      else pending.resolve({ ...target.event, type: EventType.RoomMessageEncrypted });
    });
  }
  if (outcome === 'forbidden' || outcome === 'missing' || ignoredRoot || senderIgnored) {
    expect(navigateRoomThread).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Thread not found');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Unlink thread' }).disabled).toBe(
      false
    );
  }
  if (['cached', 'encrypted', 'offline', 'replies'].includes(outcome)) {
    expect(navigateRoomThread).toHaveBeenCalledExactlyOnceWith(ROOM, '$target', undefined, {
      preserveOverviewOrigin: true,
    });
  } else expect(navigateRoomThread).not.toHaveBeenCalled();
});

it.each([
  ['source', null],
  ['counterpart', null],
  ['source during initial discovery', null],
  ['source during an error', SyncState.Error],
  ['source during reconnect', SyncState.Reconnecting],
  ['source during catchup', SyncState.Catchup],
] as const)(
  'rediscovers a mounted link chip after a reset of the %s',
  async (reset, recoveryState) => {
    const { mx, room, show, unreadNetwork: relations } = setup();
    const other = new Room('!other:example.org', mx, ME);
    other.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(other);
    const resetRoom = reset === 'counterpart' ? other : room;
    mx.reEmitter.reEmit(resetRoom, [RoomEvent.TimelineReset]);
    onTestFinished(observeThreadLinks(mx));

    const local = marker('$source', '$target', { peerRoomId: other.roomId });
    const remote = marker('$target', '$source', { roomId: other.roomId });
    const pending = deferred<{ chunk: IEvent[] }>();
    const initialPending = reset === 'source during initial discovery';
    relations.mockImplementation(async (_roomId, id) => ({
      chunk: [id === '$source' ? local : remote],
    }));
    if (initialPending) relations.mockReturnValueOnce(pending.promise);

    const label = { name: 'Linked threads (1)' };
    show(<LinkedThreadsChip room={room} threadId="$source" />);
    if (!initialPending) await screen.findByRole('button', label);
    else expect(relations).toHaveBeenCalledOnce();
    const initialRequest = relations.mock.calls[0]?.[4];
    relations.mockClear();

    const syncState = vi.spyOn(mx, 'getSyncState');
    if (recoveryState) syncState.mockReturnValue(recoveryState);
    act(() => resetRoom.resetLiveTimeline('gap', null));
    expect(screen.queryByRole('button', label)).toBeNull();
    if (initialPending) expect(initialRequest?.abortSignal?.aborted).toBe(true);
    if (recoveryState) {
      expect(relations).not.toHaveBeenCalled();
      syncState.mockReturnValue(SyncState.Syncing);
      act(() => {
        mx.emit(ClientEvent.Sync, SyncState.Syncing, recoveryState);
      });
    }
    if (initialPending) pending.resolve({ chunk: [] });

    expect(await screen.findByRole('button', label)).toBeTruthy();
    expect(relations.mock.calls.map(([roomId, id]) => [roomId, id])).toEqual([
      [ROOM, '$source'],
      [other.roomId, '$target'],
    ]);
  }
);
