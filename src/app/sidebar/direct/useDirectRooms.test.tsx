import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createStore, Provider } from 'jotai';
import {
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { useDirectRooms } from './useDirectRooms';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
const { client } = vi.hoisted(() => ({ client: { current: undefined as unknown } }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client.current }));

type FakeRoom = { roomId: string; lastActive: number; getLastActiveTimestamp: () => number };

const fakeRoom = (roomId: string, lastActive: number): FakeRoom => {
  const room: FakeRoom = { roomId, lastActive, getLastActiveTimestamp: () => room.lastActive };
  return room;
};

describe('useDirectRooms', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const setup = async () => {
    const userId = '@me:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    client.current = mx;
    const event = (roomId: string, ts: number, type = 'm.room.message', extra?: Partial<IEvent>) =>
      new MatrixEvent({
        room_id: roomId,
        event_id: `$${roomId}:${ts}`,
        origin_server_ts: ts,
        sender: userId,
        type,
        content: { msgtype: 'm.text', body: 'Hello' },
        ...extra,
      });
    for (const [roomId, ts] of [
      ['!ada', 3000],
      ['!bo', 2000],
      ['!cy', 1000],
    ] as const) {
      const room = new Room(roomId, mx, userId);
      mx.store.storeRoom(room);
      room.on(RoomEvent.Timeline, (...args) => mx.emit(RoomEvent.Timeline, ...args));
      room.on(RoomEvent.Redaction, (...args) => mx.emit(RoomEvent.Redaction, ...args));
      // eslint-disable-next-line no-await-in-loop
      await room.addLiveEvents([event(roomId, ts)], { addToState: false });
    }
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!ada', '!bo', '!cy', '!group'] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(['!ada', '!bo', '!cy']) });

    const orders: string[][] = [];
    function Probe() {
      orders.push(useDirectRooms().map((room) => room.roomId));
      return null;
    }
    const mount = () =>
      act(() => {
        renderer?.unmount();
        renderer = create(
          <Provider store={store}>
            <Probe />
          </Provider>
        );
      });
    mount();
    const live = (item: MatrixEvent) =>
      act(async () => {
        await mx.getRoom(item.getRoomId())!.addLiveEvents([item], { addToState: false });
      });
    return {
      orders,
      mx,
      mount,
      live,
      event,
      message: (id: string, ts: number) => live(event(id, ts)),
    };
  };

  it('moves a conversation to the top when a new message arrives, without churning on a tie', async () => {
    const { orders, message } = await setup();
    expect(orders.at(-1)).toEqual(['!ada', '!bo', '!cy']);

    await message('!cy', 4000);

    expect(orders.at(-1)).toEqual(['!cy', '!ada', '!bo']);
    const renders = orders.length;
    await message('!ada', 4000);
    expect(orders).toHaveLength(renders);
  });

  it('does not re-render for messages that leave the order as it is', async () => {
    const { orders, message } = await setup();
    const renders = orders.length;

    await message('!ada', 5000);
    await message('!ada', 5001);

    expect(orders).toHaveLength(renders);
  });

  it('ignores older messages loaded from history', async () => {
    const { orders, event, mx } = await setup();
    const renders = orders.length;
    const room = mx.getRoom('!cy')!;

    act(() => {
      const timeline = room.getLiveTimeline();
      mx.emit(RoomEvent.Timeline, event('!cy', 9000), room, true, false, {
        liveEvent: false,
        timeline,
      });
    });

    expect(orders).toHaveLength(renders);
  });

  it('does not move a DM on a hidden thread link, live or on remount', async () => {
    const { orders, mx, mount, live, event } = await setup();
    const initial = orders.at(-1);
    const renders = orders.length;
    await live(
      event('!cy', 4000, 'io.mindroom.thread.link', {
        content: { 'm.relates_to': { rel_type: 'm.reference', event_id: '$!cy:1000' } },
      })
    );

    expect(mx.getRoom('!cy')?.getLastActiveTimestamp()).toBe(4000);
    const liveOrders = orders.slice(renders);
    mount();
    expect({ liveOrders, remountOrder: orders.at(-1) }).toEqual({
      liveOrders: [],
      remountOrder: initial,
    });
  });

  it('reorders on decryption of a visible reference and on redaction of the newest message', async () => {
    const { orders, mx, live, event } = await setup();
    const content = {
      'm.relates_to': { rel_type: 'm.reference', event_id: '$!cy:1000' },
    };
    const encrypted = event('!cy', 4000, 'm.room.encrypted', { content });
    encrypted.on(MatrixEventEvent.Decrypted, (...args) =>
      mx.emit(MatrixEventEvent.Decrypted, ...args)
    );
    await live(encrypted);
    expect(orders.at(-1)).toEqual(['!ada', '!bo', '!cy']);

    await act(async () => {
      await encrypted.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: {
            type: 'm.room.message',
            content: { ...content, msgtype: 'm.text', body: 'Visible' },
          },
        }),
      } as never);
    });
    expect(orders.at(-1)).toEqual(['!cy', '!ada', '!bo']);

    await live(event('!cy', 5000, 'm.room.redaction', { redacts: encrypted.getId() }));
    expect(orders.at(-1)).toEqual(['!ada', '!bo', '!cy']);
  });

  it('keeps a stable array reference across unrelated parent re-renders when membership and order are unchanged', () => {
    const rooms = new Map(
      [fakeRoom('!ada', 3000), fakeRoom('!bo', 2000)].map((room) => [room.roomId, room])
    );
    const emitter = new EventEmitter();
    client.current = Object.assign(emitter, { getRoom: (roomId: string) => rooms.get(roomId) });
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!ada', '!bo'] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(['!ada', '!bo']) });

    const snapshots: unknown[] = [];
    function Probe({ tick }: { tick: number }) {
      void tick;
      snapshots.push(useDirectRooms());
      return null;
    }

    act(() => {
      renderer = create(
        <Provider store={store}>
          <Probe tick={0} />
        </Provider>
      );
    });
    act(() => {
      renderer!.update(
        <Provider store={store}>
          <Probe tick={1} />
        </Provider>
      );
    });

    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toBe(snapshots[0]);
  });
});
