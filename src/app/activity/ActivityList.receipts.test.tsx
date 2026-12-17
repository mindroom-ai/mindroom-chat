// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  createClient,
  MatrixEvent,
  ReceiptType,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { createInitializedThreadForRoot } from '../event-store/sdk/threadBootstrapSdk';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { markClientClosed, markClientDeactivated } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import {
  clearThreadReceiptTargets,
  getThreadReceiptTargetTs,
} from '../matrix/threadReceiptTargets';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
} from '../threads/cross-room/crossRoomThreadIndex';
import { ActivityList } from './ActivityList';
import { ActivityRowsFeature } from './ActivityRowsFeature';
import { activityUnreadOnlyAtom } from './activityState';

vi.mock('../agent-audit/useAgentAudit', () => ({ useAgentAuditAvailable: () => false }));

const me = '@reader:example.org';
const roomId = '!receipt-test:example.org';
const now = Date.now();

const deferredEvent = () => {
  let resolve!: (event: IEvent) => void;
  const promise = new Promise<IEvent>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  const previous = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const room = new Room(roomId, mx, me, { timelineSupport: true });
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  const stop = keepUnthreadedReceiptEvents(mx);
  onTestFinished(() => {
    cleanup();
    stop();
    markClientClosed(mx);
    clearThreadReceiptTargets(me);
    Thread.hasServerSideSupport = previous;
  });
  const store = createStore();
  store.set(activityUnreadOnlyAtom, true);
  const mount = (path = '/activity/') =>
    render(
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <ScreenSizeProvider value={ScreenSize.Desktop}>
              <MemoryRouter initialEntries={[path]}>
                <ActivityRowsFeature />
                <ActivityList variant="page" />
              </MemoryRouter>
            </ScreenSizeProvider>
          </ClientConfigProvider>
        </MatrixClientProvider>
      </Provider>
    );
  const addThread = (key: string, type: ReceiptType, synthetic = false) => {
    const rootId = `$${key}`;
    const message = (
      id: string,
      offset: number,
      relation?: { rel_type: string; event_id: string }
    ): IEvent => ({
      event_id: id,
      room_id: roomId,
      sender: relation ? '@writer:example.org' : me,
      type: 'm.room.message',
      origin_server_ts: now + offset,
      unsigned: {},
      content: { msgtype: 'm.text', body: id, ...(relation && { 'm.relates_to': relation }) },
    });
    const reply = (id: string, offset: number) =>
      message(id, offset, { rel_type: 'm.thread', event_id: rootId });
    const root = new MatrixEvent(message(rootId, -5_000));
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const thread = createInitializedThreadForRoot(room, root);
    // A clean device knows the later ordinary reply, not the earlier stream or its finish.
    thread.addEvents([new MatrixEvent(reply(`$ordinary-${key}`, -3_000))], false);
    const parent = reply(`$stream-${key}`, -4_000);
    parent.content['io.mindroom.stream_status'] = 'streaming';
    const finish = message(`$finish-${key}`, -2_000, {
      rel_type: 'm.replace',
      event_id: parent.event_id,
    });
    finish.content['m.new_content'] = {
      msgtype: 'm.text',
      body: 'Finished',
      'io.mindroom.stream_status': 'completed',
    };
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        content: { [finish.event_id]: { [type]: { [me]: { thread_id: rootId, ts: now } } } },
      }),
      synthetic
    );
    const entry = buildCrossRoomThreadIndexEntry({ room, threadRootId: rootId, currentUserId: me });
    if (!entry) throw new Error('Expected an indexed thread');
    // Keep the index fixed: the visible row has to refresh without an index build or a new sync.
    store.set(crossRoomThreadIndexAtom, (index) => ({
      ...index,
      entries: new Map([...index.entries, [entry.key, entry]]),
      bootstrapped: true,
    }));
    return {
      finish,
      parent,
      addNewerReply: () => thread.addEvents([new MatrixEvent(reply('$newer', -1_000))], false),
    };
  };
  return { mx, room, mount, addThread };
};

it.each([
  { type: ReceiptType.Read, newer: false },
  { type: ReceiptType.ReadPrivate, newer: true },
])(
  'recovers an off-screen $type finish without reading newer replies ($newer)',
  async ({ type, newer }) => {
    const { mx, room, mount, addThread } = setup();
    const { parent, finish, addNewerReply } = addThread('root', type);
    const response = deferredEvent();
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (_roomId, id) => {
      if (id === finish.event_id) return response.promise;
      if (id === parent.event_id) return parent;
      throw new Error('Unexpected lookup');
    });
    const list = mount();
    expect(screen.getByText('1 new')).toBeTruthy();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => {
      if (newer) addNewerReply();
      response.resolve(finish);
    });
    expect(fetch.mock.calls.map(([room, id]) => [room, id])).toEqual([
      [roomId, finish.event_id],
      [roomId, parent.event_id],
    ]);
    if (newer) {
      expect(screen.getByText('1 new')).toBeTruthy();
      expect(screen.getByText('$newer')).toBeTruthy();
    } else expect(screen.queryByText('1 new')).toBeNull();
    expect(room.findEventById(finish.event_id)).toBeUndefined();
    expect(room.findEventById(parent.event_id)).toBeUndefined();
    expect(getThreadReceiptTargetTs(me, roomId, '$root', finish.event_id)).toBe(
      finish.origin_server_ts
    );
    list.unmount();
    mount();
    expect(fetch).toHaveBeenCalledTimes(2);
  }
);

it('only requests visible, acknowledged targets and discards failed or late proof', async () => {
  const { mx, mount, addThread } = setup();
  const wrong = addThread('wrong', ReceiptType.Read).finish;
  const failed = addThread('failed', ReceiptType.Read).finish;
  const late = addThread('late', ReceiptType.ReadPrivate).finish;
  addThread('synthetic', ReceiptType.Read, true);
  const first = deferredEvent();
  const last = deferredEvent();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (_roomId, id) => {
    if (id === wrong.event_id) return first.promise;
    if (id === late.event_id) return last.promise;
    throw new Error('Lookup failed');
  });
  mount('/activity/?tab=saved');
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: /^Replies/ }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('switch', { name: 'Unread' }));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () =>
    first.resolve({
      ...wrong,
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$late' } },
    })
  );
  expect(fetch.mock.calls.map(([, id]) => id)).toEqual([
    wrong.event_id,
    failed.event_id,
    late.event_id,
  ]);
  await act(async () => {
    markClientDeactivated(mx);
    last.resolve({
      ...late,
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$late' } },
    });
  });
  expect(fetch.mock.calls[2]?.[2]?.abortSignal?.aborted).toBe(true);
  expect(screen.getAllByText('1 new')).toHaveLength(4);
  expect(getThreadReceiptTargetTs(me, roomId, '$late', late.event_id)).toBeUndefined();
});
