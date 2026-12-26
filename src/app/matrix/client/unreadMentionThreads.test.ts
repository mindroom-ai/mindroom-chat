import { expect, it, onTestFinished, vi } from 'vitest';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  SyncState,
  type IEvent,
} from 'matrix-js-sdk';
import { markClientDeactivated, onClientDeactivate } from './closeClient';
import { watchUnreadMentionThreads } from './unreadMentionThreads';

const me = '@reader:example.org';
const root = '$schedule';

const fixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room('!library:example.org', mx, me);
  mx.store.storeRoom(room);
  room.updateMyMembership('join');
  const event = (id: string, ts = 1, content: Record<string, unknown> = {}): IEvent => ({
    event_id: id,
    room_id: room.roomId,
    sender: '@writer:example.org',
    type: 'm.room.message',
    origin_server_ts: ts,
    unsigned: {},
    content,
  });
  vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async (_, id) => event(id));
  onClientDeactivate(mx, watchUnreadMentionThreads(mx));
  onTestFinished(() => markClientDeactivated(mx));
  const sync = (state = SyncState.Syncing) => mx.emit(ClientEvent.Sync, state, null);
  return { mx, room, event, sync };
};

it('registers unknown server highlights only on live sync before deactivation', async () => {
  const { mx, room, event, sync } = fixture();
  const known = room.createThread('$known', new MatrixEvent(event('$known')), [], false, true);
  const create = vi.spyOn(room, 'createThread');
  room.serverThreadUnreadNotifications = {
    [root]: { highlight_count: 1 },
    [known.id]: { highlight_count: 2 },
    $totalOnly: { notification_count: 4 },
    $zero: { highlight_count: 0 },
  };
  sync(SyncState.Prepared);
  expect(create).not.toHaveBeenCalled();
  sync();
  await vi.waitFor(() => expect(room.getThread(root)?.rootEvent?.getId()).toBe(root));
  expect(create).toHaveBeenCalledExactlyOnceWith(root, undefined, [], false);
  expect(room.getThread(known.id)).toBe(known);
  markClientDeactivated(mx);
  room.serverThreadUnreadNotifications = { $new: { highlight_count: 1 } };
  sync();
  expect(create).toHaveBeenCalledTimes(1);
});

it('does not revive a deleted thread while its server highlight persists', async () => {
  const { mx, room, event, sync } = fixture();
  vi.spyOn(mx, 'getOrCreateFilter').mockResolvedValue('thread-list');
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ chunk: [event('$listed')] });
  await room.fetchRoomThreads();
  room.serverThreadUnreadNotifications = { [root]: { highlight_count: 1 } };
  sync();
  await vi.waitFor(() => expect(room.getThread(root)?.rootEvent?.getId()).toBe(root));
  const map = mx.getEventMapper();
  await room.addLiveEvents(
    [map(event('$reply', 2, { 'm.relates_to': { rel_type: 'm.thread', event_id: root } }))],
    { fromCache: false, addToState: false }
  );
  room.tryApplyRedaction(
    map({ ...event('$redaction', 3), type: 'm.room.redaction', redacts: '$reply' })
  );
  expect(room.getThread(root)).toBeNull();
  sync();
  sync();
  expect(room.getThread(root)).toBeNull();
  expect(mx.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(room.roomId, root, expect.anything());

  room.serverThreadUnreadNotifications = {};
  sync();
  room.serverThreadUnreadNotifications = { [root]: { highlight_count: 1 } };
  sync();
  expect(room.getThread(root)).not.toBeNull();
});
