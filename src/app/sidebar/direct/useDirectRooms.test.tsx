import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, RelationType, RoomEvent } from 'matrix-js-sdk';
import { useDirectRooms } from './useDirectRooms';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
const { client } = vi.hoisted(() => ({ client: { current: undefined as unknown } }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client.current }));

const event = (
  roomId: string,
  ts: number,
  type = 'm.room.message',
  content: Record<string, unknown> = {},
  stateKey?: string
) =>
  new MatrixEvent({
    room_id: roomId,
    event_id: `$${ts}`,
    origin_server_ts: ts,
    type,
    content,
    state_key: stateKey,
  });

const fakeRoom = (roomId: string, ts: number) => {
  const main = [event(roomId, ts)];
  const replies: MatrixEvent[] = [];
  return {
    roomId,
    main,
    replies,
    getLiveTimeline: () => ({ getEvents: () => main }),
    getThreads: () => [{ events: replies }],
    getLastActiveTimestamp: () => main.at(-1)?.getTs() ?? 0,
  };
};

const related = (rel_type: RelationType, event_id: string) => ({
  'm.relates_to': { rel_type, event_id },
});

describe('useDirectRooms', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const setup = (
    beforeMount?: (rooms: ReadonlyMap<string, ReturnType<typeof fakeRoom>>) => void
  ) => {
    const rooms = new Map(
      [
        fakeRoom('!ada', 3000),
        fakeRoom('!bo', 2000),
        fakeRoom('!cy', 1000),
        fakeRoom('!group', 8000),
      ].map((room) => [room.roomId, room])
    );
    const emitter = new EventEmitter();
    client.current = Object.assign(emitter, { getRoom: (roomId: string) => rooms.get(roomId) });
    const store = createStore();
    store.set(allRoomsAtom, {
      type: 'INITIALIZE',
      rooms: ['!ada', '!bo', '!cy', '!cy', '!group', '!missing'],
    });
    store.set(mDirectAtom, {
      type: 'INITIALIZE',
      rooms: new Set(['!ada', '!bo', '!cy', '!missing']),
    });
    beforeMount?.(rooms);

    const orders: string[][] = [];
    function Probe() {
      orders.push(useDirectRooms().map((room) => room.roomId));
      return null;
    }
    act(() => {
      renderer = create(
        <Provider store={store}>
          <Probe />
        </Provider>
      );
    });
    const append = (next: MatrixEvent, live = true) =>
      act(() => {
        const room = rooms.get(next.getRoomId()!)!;
        const timeline =
          next.getRelation()?.rel_type === RelationType.Thread ? room.replies : room.main;
        timeline.push(next);
        emitter.emit(RoomEvent.Timeline, next, room, false, false, { liveEvent: live });
      });
    const message = (roomId: string, ts: number, live = true) => append(event(roomId, ts), live);
    return { orders, message, append };
  };

  it('opens in message activity order, counting thread replies but not newer state events', () => {
    const { orders } = setup((rooms) => {
      rooms.get('!cy')!.main.push(event('!cy', 9000, 'm.room.topic', {}, ''));
      const reply = event('!bo', 4000, 'm.room.message', related(RelationType.Thread, '$2000'));
      rooms.get('!bo')!.replies.push(reply);
    });
    expect(orders.at(-1)).toEqual(['!bo', '!ada', '!cy']);
  });

  it('does not promote a conversation on live state events, reactions or edits', () => {
    const { orders, append } = setup();
    const renders = orders.length;
    append(event('!cy', 4000, 'm.room.topic', {}, ''));
    append(event('!cy', 5000, 'm.reaction', related(RelationType.Annotation, '$1000')));
    append(event('!cy', 6000, 'm.room.message', related(RelationType.Replace, '$1000')));
    expect(orders).toHaveLength(renders);
    expect(orders.at(-1)).toEqual(['!ada', '!bo', '!cy']);
  });

  it('moves a conversation to the top on a live thread reply absent from the main timeline', () => {
    const { orders, append } = setup();
    append(event('!cy', 4000, 'm.room.message', related(RelationType.Thread, '$1000')));
    expect(orders.at(-1)).toEqual(['!cy', '!ada', '!bo']);
  });

  it('moves a conversation to the top when a new message arrives in it', () => {
    const { orders, message } = setup();
    expect(orders.at(-1)).toEqual(['!ada', '!bo', '!cy']);

    message('!cy', 4000);

    expect(orders.at(-1)).toEqual(['!cy', '!ada', '!bo']);
  });

  it('keeps the original membership order when activity timestamps tie after a move', () => {
    const { orders, message } = setup();
    message('!cy', 4000);
    message('!ada', 4000);
    expect(orders.at(-1)).toEqual(['!ada', '!cy', '!bo']);
  });

  it('does not re-render for messages that leave the order as it is', () => {
    const { orders, message } = setup();
    const renders = orders.length;

    message('!ada', 5000);
    message('!ada', 5001);

    expect(orders).toHaveLength(renders);
  });

  it('ignores messages that are not live', () => {
    const { orders, message } = setup();
    const renders = orders.length;

    message('!cy', 9000, false);

    expect(orders).toHaveLength(renders);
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
