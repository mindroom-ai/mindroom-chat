import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  FeatureSupport,
  MatrixEvent,
  RelationType,
  Room,
  RoomEvent,
  SyncState,
  Thread,
  type IEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { relistThreadsAfterGaps, threadListGapReadyAtom } from '../../matrix/client/threadListGaps';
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
    sender: '@ada:example.org',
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

  const mount = (mx: unknown, joined: string[], direct = joined) => {
    client.current = mx;
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(direct) });

    const snapshots: Room[][] = [];
    function Probe() {
      snapshots.push(useDirectRooms());
      return null;
    }
    const render = () =>
      act(() => {
        const el = (
          <Provider store={store}>
            <Probe />
          </Provider>
        );
        if (renderer) renderer.update(el);
        else renderer = create(el);
      });
    render();
    const order = () => snapshots.at(-1)?.map((room) => room.roomId);
    return { snapshots, order, render };
  };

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
    beforeMount?.(rooms);
    const list = mount(
      Object.assign(emitter, { getRoom: (roomId: string) => rooms.get(roomId) }),
      ['!ada', '!bo', '!cy', '!cy', '!group', '!missing'],
      ['!ada', '!bo', '!cy', '!missing']
    );
    const append = (next: MatrixEvent, live = true) =>
      act(() => {
        const room = rooms.get(next.getRoomId()!)!;
        const timeline =
          next.getRelation()?.rel_type === RelationType.Thread ? room.replies : room.main;
        timeline.push(next);
        emitter.emit(RoomEvent.Timeline, next, room, false, false, { liveEvent: live });
      });
    const message = (roomId: string, ts: number, live = true) => append(event(roomId, ts), live);
    return { ...list, message, append };
  };

  it('opens in message activity order, counting thread replies but not newer state events', () => {
    const { orders } = setup((rooms) => {
      rooms.get('!cy')!.main.push(event('!cy', 9000, 'm.room.topic', {}, ''));
      const reply = event('!bo', 4000, 'm.room.message', related(RelationType.Thread, '$2000'));
      rooms.get('!bo')!.replies.push(reply);
    });
    expect(order()).toEqual(['!bo', '!ada', '!cy']);
  });

  it('does not promote a conversation on live state events, reactions or edits', () => {
    const { order, snapshots, append } = setup();
    const renders = snapshots.length;
    append(event('!cy', 4000, 'm.room.topic', {}, ''));
    append(event('!cy', 5000, 'm.reaction', related(RelationType.Annotation, '$1000')));
    append(event('!cy', 6000, 'm.room.message', related(RelationType.Replace, '$1000')));
    expect(snapshots).toHaveLength(renders);
    expect(order()).toEqual(['!ada', '!bo', '!cy']);
  });

  it('moves a conversation to the top on a live thread reply absent from the main timeline', () => {
    const { order, append } = setup();
    append(event('!cy', 4000, 'm.room.message', related(RelationType.Thread, '$1000')));
    expect(order()).toEqual(['!cy', '!ada', '!bo']);
  });

  it.each(['unopened', 'unlisted', 'retried'])(
    'reorders after gap repair for a %s thread',
    async (kind) => {
      const mx = createClient({
        baseUrl: 'https://example.org',
        userId: '@ada:example.org',
        timelineSupport: true,
        fetchFn: async () => {
          throw new Error('Unexpected Matrix request');
        },
      });
      const ada = new Room('!ada:example.org', mx, '@ada:example.org', { timelineSupport: true });
      const bo = new Room('!bo:example.org', mx, '@ada:example.org', { timelineSupport: true });
      mx.store.storeRoom(ada);
      mx.store.storeRoom(bo);
      mx.reEmitter.reEmit(ada, [RoomEvent.Timeline]);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
        chunk: [],
        start: 'fwd',
        end: 'back',
      });
      const add = (room: Room, next: MatrixEvent) =>
        room.addLiveEvents([next], { addToState: false });
      const root = event(ada.roomId, 50).event;
      const reply = (ts: number) =>
        event(ada.roomId, ts, 'm.room.message', related(RelationType.Thread, root.event_id!));
      const prior = reply(150);
      const missed = reply(300);
      const listed = (latest: IEvent, count: number) => ({
        ...root,
        unsigned: {
          'm.relations': {
            'm.thread': { latest_event: latest, count, current_user_participated: false },
          },
        },
      });
      const before = listed(prior.event, 1);
      const after = listed(missed.event, 2);
      const list = vi.spyOn(mx, 'createThreadListMessagesRequest').mockResolvedValue({
        start: 'before',
        chunk: kind === 'unlisted' ? [] : [before],
      });
      vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(before);
      const failure = new ConnectionError('latest reply page failed');
      const relations = vi.spyOn(mx, 'fetchRelations');
      if (kind === 'retried') {
        relations.mockRejectedValueOnce(failure).mockResolvedValueOnce({
          chunk: [missed.event, prior.event],
          next_batch: 'older',
        });
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { hasServerSideListSupport, hasServerSideSupport } = Thread;
      Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
      const stop = relistThreadsAfterGaps(mx);
      try {
        await add(bo, event(bo.roomId, 200));
        await ada.createThreadsTimelineSets();
        await ada.fetchRoomThreads();
        const existing = ada.getThread(root.event_id!);
        if (kind === 'retried') {
          existing!.initialEventsFetched = true;
          await add(ada, prior);
        }
        const { snapshots, order } = mount(mx, [ada.roomId, bo.roomId]);
        expect(order()).toEqual([bo.roomId, ada.roomId]);
        const renders = snapshots.length;
        const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
        mx.on(RoomEvent.Timeline, onTimeline);
        list.mockImplementation(async () => ({ start: 'after', chunk: [structuredClone(after)] }));
        const ready = threadListGapReadyAtom(ada);
        const waitForRepair = () => vi.waitFor(() => expect(appJotaiStore.get(ready)).toBe(true));
        await act(async () => {
          ada.resetLiveTimeline('sync-back', 'sync-forward');
          expect(appJotaiStore.get(ready)).toBe(false);
          if (kind === 'retried')
            await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), failure));
          else await waitForRepair();
        });
        if (kind === 'retried') {
          expect(appJotaiStore.get(ready)).toBe(false);
          expect(snapshots).toHaveLength(renders);
          await act(async () => {
            mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
            await waitForRepair();
          });
          expect(relations).toHaveBeenCalledTimes(2);
          expect(existing?.findEventById(missed.getId()!)).toBeDefined();
        } else {
          const repaired = ada.getThread(root.event_id!);
          if (kind === 'unopened') expect(repaired).toBe(existing);
          expect(repaired?.replyToEvent?.getId()).toBe(missed.getId());
          expect(repaired?.findEventById(missed.getId()!)).toBeUndefined();
        }
        expect(onTimeline.mock.calls.some(([, , , , data]) => data.liveEvent)).toBe(false);
        expect(snapshots).toHaveLength(renders + 1);
        expect(order()).toEqual([ada.roomId, bo.roomId]);
      } finally {
        stop();
        warn.mockRestore();
        Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
      }
    }
  );

  it('moves a conversation to the top when a new message arrives in it', () => {
    const { order, message } = setup();
    expect(order()).toEqual(['!ada', '!bo', '!cy']);

    message('!cy', 4000);

    expect(order()).toEqual(['!cy', '!ada', '!bo']);
  });

  it('keeps the original membership order when activity timestamps tie after a move', () => {
    const { order, message } = setup();
    message('!cy', 4000);
    message('!ada', 4000);
    expect(order()).toEqual(['!ada', '!cy', '!bo']);
  });

  it('does not re-render for messages that leave the order as it is', () => {
    const { snapshots, message } = setup();
    const renders = snapshots.length;

    message('!ada', 5000);
    message('!ada', 5001);

    expect(snapshots).toHaveLength(renders);
  });

  it('ignores messages that are not live', () => {
    const { snapshots, message } = setup();
    const renders = snapshots.length;

    message('!cy', 9000, false);

    expect(snapshots).toHaveLength(renders);
  });

  it('keeps a stable array reference across unrelated parent re-renders when membership and order are unchanged', () => {
    const rooms = new Map(
      [fakeRoom('!ada', 3000), fakeRoom('!bo', 2000)].map((room) => [room.roomId, room])
    );
    const { snapshots, render } = mount(
      Object.assign(new EventEmitter(), { getRoom: (roomId: string) => rooms.get(roomId) }),
      ['!ada', '!bo']
    );
    render();

    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toBe(snapshots[0]);
  });
});
