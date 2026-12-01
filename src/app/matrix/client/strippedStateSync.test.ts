import { IDBFactory } from 'fake-indexeddb';
import { ClientEvent, createClient, SyncState } from 'matrix-js-sdk';
import { IndexedDBStore } from 'matrix-js-sdk/lib/store/indexeddb';
import { expect, it, vi } from 'vitest';
import { declineInvite } from '../../notifications/inbox/declineInvite';
import { installEventContentGuard } from '../protocol/untrustedContent';

const userId = '@alice:example.org';
const inviteId = '!invite:example.org';
const knockId = '!knock:example.org';
const joinId = '!join:example.org';
const membership = (value: string) => ({
  type: 'm.room.member',
  state_key: userId,
  content: { membership: value },
});
const malformedEntries = [
  null,
  false,
  [],
  { type: ['m.room.name'], state_key: '', content: { name: 'Not a string type' } },
  { type: 'm.room.name', state_key: [], content: { name: 'Not a string key' } },
];
const validName = {
  type: 'm.room.name',
  state_key: '',
  sender: '@pat:example.org',
  content: { name: 'Retained name' },
  event_id: '$name',
  origin_server_ts: 123,
  unsigned: { age: 1 },
};
const stripped = (value: string) => ({
  events: [
    ...malformedEntries,
    { ...validName },
    { ...membership(value), sender: {}, event_id: [], origin_server_ts: '123', unsigned: true },
  ],
});
const strippedRoom = (kind: 'invite' | 'knock') => ({ [`${kind}_state`]: stripped(kind) });
const snapshot = () => ({
  next_batch: 'position',
  rooms: {
    invite: {
      [inviteId]: strippedRoom('invite'),
      '!broken:example.org': { invite_state: { events: 'not an array' } },
    },
    knock: { [knockId]: strippedRoom('knock') },
    join: {
      [joinId]: {
        state: { events: [{ ...membership('join'), sender: userId, event_id: '$join' }] },
        timeline: { events: [], prev_batch: 'history', limited: false },
      },
    },
  },
});
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

it.each(['live', 'saved'])(
  'preserves joined rooms and declinable invites through %s sync with malformed stripped state',
  async (source) => {
    installEventContentGuard();
    const options = { indexedDB: new IDBFactory(), dbName: 'stripped-state-sync' };
    if (source === 'saved') {
      // Write a legacy snapshot without sending it through the live sync processor.
      const writer = new IndexedDBStore(options);
      await writer.startup();
      await writer.setSyncData(snapshot() as unknown as Parameters<typeof writer.setSyncData>[0]);
      await writer.save(true);
      await writer.destroy();
    }
    const store = new IndexedDBStore(options);
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId,
      accessToken: 'token',
      store,
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/versions')) return json({ versions: ['v1.11'] });
        if (url.pathname.includes('/pushrules')) return json({ global: {} });
        if (url.pathname.endsWith('/filter')) return json({ filter_id: 'filter' });
        if (!url.pathname.endsWith('/sync')) return json({});
        if (source === 'live' && !url.searchParams.has('since')) return json(snapshot());
        return new Promise<Response>(() => {});
      },
    });
    const unexpected = vi.fn();
    mx.on(ClientEvent.SyncUnexpectedError, unexpected);
    try {
      await store.startup();
      await mx.startClient();
      const state = source === 'live' ? SyncState.Syncing : SyncState.Prepared;
      await vi.waitFor(() => expect(mx.getSyncState()).toBe(state));
      expect(unexpected).not.toHaveBeenCalled();
      expect(mx.getRoom(joinId)?.getMyMembership()).toBe('join');
      expect(mx.getRoom(inviteId)?.getMyMembership()).toBe('invite');
      expect(mx.getRoom(inviteId)?.name).toBe('Retained name');
      expect(mx.getRoom(knockId)?.getMyMembership()).toBe('knock');
      const saved = await store.getSavedSync();
      for (const [kind, events] of [
        ['invite', saved?.roomsData.invite[inviteId]?.invite_state.events],
        ['knock', saved?.roomsData.knock[knockId]?.knock_state.events],
      ] as const) {
        const extra = source === 'live' ? { room_id: `!${kind}:example.org` } : {};
        expect(events).toEqual([
          { ...validName, ...extra },
          { ...membership(kind), ...extra },
        ]);
      }
      await declineInvite(mx, inviteId);
      expect(mx.getRoom(inviteId)).toBeNull();
    } finally {
      mx.stopClient();
      await store.destroy();
    }
  }
);
