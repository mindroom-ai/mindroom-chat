import { ClientEvent, createClient, type MatrixEvent, RoomEvent, SyncState } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../event-store/engine/backfillScheduler';
import { scheduleReconcile } from '../event-store/engine/reconciler';
import { listenForChatUiActions } from './chatUiController';
import { agentId, makeUiEvent, roomId, viewerId } from './testUtils';

const canvas = (threadId: string | null = '$thread') => {
  const event = makeUiEvent({
    action: 'show_canvas',
    thread_id: threadId,
    canvas: { title: 'Preview', html: '<p>Mockup</p>' },
  }).event;
  if (threadId === null) delete event.content!['m.relates_to'];
  return event;
};

const root = {
  event_id: '$thread',
  sender: viewerId,
  type: 'm.room.message',
  origin_server_ts: 98_000,
  content: { msgtype: 'm.text', body: 'root' },
};
const members = [viewerId, agentId].map((sender) => ({
  event_id: `$member-${sender}`,
  sender,
  state_key: sender,
  type: 'm.room.member',
  origin_server_ts: 97_000,
  content: { membership: 'join' },
}));

const syncFixture = (fetchFn?: typeof fetch) => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: viewerId,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn,
  });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const api = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => true });
  mx['syncApi'] = api;
  const room = api.createRoom(roomId);
  mx.store.storeRoom(room);
  const onAction = vi.fn();
  const listen = (threadId?: string) =>
    listenForChatUiActions({
      mx,
      room,
      threadId,
      now: () => 100_000,
      isForeground: () => true,
      autoOpenFromHomeservers: ['example.org'],
      onAction,
    });
  const rooms = (events: object[], state: object[] = []) =>
    structuredClone({ join: { [roomId]: { timeline: { events }, state: { events: state } } } });
  let batch = 0;
  const sync = async (events: object[], state: object[] = []) => {
    const old = batch;
    const next_batch = String(++batch);
    await api['processSyncResponse'](
      { catchingUp: false, oldSyncToken: String(old), nextSyncToken: next_batch },
      { next_batch, rooms: rooms(events, state) }
    );
    api['updateSyncState'](SyncState.Syncing);
  };
  return { mx, room, api, rooms, sync, onAction, listen };
};

it.each(['cleartext', 'late key', 'already decrypted'] as const)(
  'opens a live canvas when reconciliation won the race with /sync (%s)',
  async (mode) => {
    const clear = canvas();
    const encrypted = mode !== 'cleartext';
    const request = encrypted
      ? {
          ...clear,
          type: 'm.room.encrypted',
          content: { 'm.relates_to': clear.content!['m.relates_to'] },
        }
      : clear;
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ chunk: [request] }));
    const { mx, room, sync, onAction, listen } = syncFixture(fetchFn);
    if (encrypted) vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue();
    const decrypt = (event: MatrixEvent) =>
      event.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: { type: clear.type, content: clear.content } }),
      } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
    await sync([root], members);
    await sync([
      {
        ...clear,
        event_id: '$earlier',
        origin_server_ts: 99_000,
        content: {
          msgtype: 'm.notice',
          body: 'Earlier reply',
          'm.relates_to': clear.content!['m.relates_to'],
        },
      },
    ]);
    const thread = room.getThread(root.event_id)!;
    const placements: Array<{ toStart: boolean; live: boolean }> = [];
    mx.on(RoomEvent.Timeline, (event, _room, toStart, _removed, data) => {
      if (event.getId() === request.event_id)
        placements.push({ toStart: !!toStart, live: data.liveEvent });
    });
    const syncDelivery = vi.fn();
    mx.on(ClientEvent.Event, (event) => {
      if (event.getId() === request.event_id) syncDelivery(event);
    });
    const stop = listen(thread.id);
    try {
      const result = await scheduleReconcile({
        mx,
        sessionId: 'ui-actions',
        scheduler: createBackfillScheduler({ mx }),
        roomId,
        room,
        threadId: thread.id,
        persistRepair: () => ({ rawEvents: [], loadedReplyCount: 1, write: Promise.resolve(true) }),
      });
      const url = new URL(String(fetchFn.mock.calls[0]?.[0]));
      expect(decodeURIComponent(url.pathname)).toMatch(/\/relations\/\$thread$/);
      expect(url.search).toBe('?dir=b&limit=200&recurse=true');
      expect(result.repaired).toBe(true);
      const held = thread.findEventById(request.event_id!)!;
      expect(held).toBeDefined();
      expect(placements).toEqual([{ toStart: false, live: false }]);
      if (mode === 'already decrypted') await decrypt(held);
      expect(onAction).not.toHaveBeenCalled();
      expect(syncDelivery).not.toHaveBeenCalled();

      await sync([request]);
      expect(syncDelivery).toHaveBeenCalledOnce();
      // The SDK does not emit a live timeline placement for the already indexed ID.
      expect(placements).toEqual([{ toStart: false, live: false }]);
      if (mode === 'late key') {
        expect(onAction).not.toHaveBeenCalled();
        await decrypt(held);
      }
      expect(onAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'show_canvas', eventId: request.event_id })
      );
      expect(onAction.mock.calls[0]?.[0].event).toBe(held);
      await sync([request]);
      expect(onAction).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  }
);

it.each([
  { threadId: '$thread', place: 'the first reply of a new thread' },
  { threadId: null, place: 'the main timeline' },
])('opens a live canvas on $place', async ({ threadId }) => {
  const { room, sync, onAction, listen } = syncFixture();
  await sync([root], members);
  expect(room.getThread(root.event_id)).toBeFalsy();
  const stop = listen(threadId ?? undefined);
  try {
    const request = canvas(threadId);
    await sync([request]);
    expect(onAction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: 'show_canvas', eventId: request.event_id })
    );
  } finally {
    stop();
  }
});

it('records a saved-sync canvas before Prepared without opening it on replay or redelivery', async () => {
  const { mx, api, rooms, sync, onAction, listen } = syncFixture();
  const cached = canvas(null);
  vi.spyOn(mx.store, 'getSavedSync').mockResolvedValue({
    nextBatch: 'saved',
    roomsData: rooms([root, cached], members),
    accountData: [],
  });
  const receivedAt: Array<SyncState | null> = [];
  mx.on(ClientEvent.Event, (event) => {
    if (event.getId() === cached.event_id) receivedAt.push(mx.getSyncState());
  });
  const stop = listen();
  try {
    await api.restoreFromCache();
    expect(receivedAt).toEqual([null]);
    expect(mx.getSyncState()).toBe(SyncState.Prepared);
    expect(onAction).not.toHaveBeenCalled();

    await sync([]); // First network batch advances Prepared to Syncing.
    await sync([cached]);
    expect(receivedAt).toEqual([null, SyncState.Syncing]);
    expect(onAction).not.toHaveBeenCalled();
    await sync([{ ...cached, event_id: '$new' }]);
    expect(onAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ eventId: '$new' }));
  } finally {
    stop();
  }
});
