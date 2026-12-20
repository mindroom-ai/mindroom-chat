import 'fake-indexeddb/auto';
import { createClient, MemoryStore, SyncState } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { bindRecallAccess, filterRecallObservations } from '../../cache/db/cacheStoreRecallAccess';
import { createSyncEngine } from '../syncEngine';

const reader = '@reader:example.test';
const roomId = '!room:example.test';
const original = {
  event_id: '$original',
  sender: reader,
  type: 'm.room.message',
  origin_server_ts: 2,
  content: { msgtype: 'm.text', body: 'Original prose' },
};
const replayed = {
  ...original,
  unsigned: {
    'm.relations': {
      'm.replace': {
        ...original,
        event_id: '$cached-edit',
        origin_server_ts: 3,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
          'm.new_content': { msgtype: 'm.text', body: 'Old revision' },
        },
      },
    },
  },
};
const response = (events: (typeof original)[]) => ({
  next_batch: 'position',
  rooms: {
    invite: {},
    leave: {},
    knock: {},
    join: {
      [roomId]: {
        summary: { 'm.heroes': [] },
        ephemeral: { events: [] },
        account_data: { events: [] },
        unread_notifications: {},
        state: {
          events: [
            {
              event_id: '$join',
              origin_server_ts: 1,
              type: 'm.room.member',
              state_key: reader,
              sender: reader,
              content: { membership: 'join' },
            },
          ],
        },
        timeline: { events, prev_batch: 'previous', limited: false },
      },
    },
  },
});

it.each([false, true])(
  'records the raw server original, not a replayed edit (saved sync: %s)',
  async (saved) => {
    const store = new MemoryStore();
    if (saved)
      vi.spyOn(store, 'getSavedSync').mockResolvedValue({
        accountData: [],
        nextBatch: 'saved',
        roomsData: response([replayed]).rooms,
      });
    let deliver: ((value: Response) => void) | undefined;
    const mx = createClient({
      baseUrl: `https://${saved ? 'saved' : 'cold'}.example.test`,
      userId: reader,
      accessToken: 'fixture',
      store,
      timelineSupport: true,
      fetchFn: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/versions')) return Response.json({ versions: ['v1.11'] });
        if (path.endsWith('/pushrules/')) return Response.json({ global: {} });
        if (path.endsWith('/filter')) return Response.json({ filter_id: 'filter' });
        if (path.endsWith('/sync'))
          return new Promise<Response>((resolve) => {
            deliver ??= resolve;
          });
        return Response.json({});
      },
    });
    const engine = createSyncEngine({ mx });
    const observed = async () => {
      const room = mx.getRoom(roomId)!;
      const generation = await bindRecallAccess(engine.sessionId, mx, room);
      return filterRecallObservations(engine.sessionId, roomId, generation, [
        '$original',
        '$cached-edit',
      ]);
    };
    engine.start();
    try {
      await mx.startClient({ lazyLoadMembers: false });
      await vi.waitFor(() => expect(deliver).toBeDefined());
      if (saved) {
        await vi.waitFor(() => expect(mx.getSyncState()).toBe(SyncState.Prepared));
        expect(await observed()).toEqual(new Set());
      }
      deliver!(Response.json(response([original])));
      await vi.waitFor(async () => expect(await observed()).toEqual(new Set(['$original'])));
      if (saved)
        expect(mx.getRoom(roomId)?.findEventById('$original')?.getUnsigned()).toMatchObject(
          replayed.unsigned
        );
    } finally {
      engine.stop();
      mx.stopClient();
    }
  }
);
