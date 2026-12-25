import { createClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { joinedModelCandidates } from '../runtimeDeviceTrust';
import { startClient } from './clientSyncPolicy';
import { watchMemberList } from './roomMemberGaps';
import { closeClient } from './closeClient';

const me = '@reader:example.org';
const bot = '@mindroom_helper:example.org';
const old = '@old:example.org';
const id = '!room:example.org';
const member = (user: string, membership = 'join') => ({
  room_id: id,
  event_id: `$${user}${membership}`,
  type: 'm.room.member',
  state_key: user,
  sender: user,
  origin_server_ts: 1,
  content: { membership },
});
const setup = async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: me, store: new MemoryStore() });
  vi.spyOn(mx, 'startClient').mockResolvedValue();
  const room = new Room(id, mx, me, { lazyLoadMembers: true, timelineSupport: true });
  room.currentState.setStateEvents([new MatrixEvent(member(me))]);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  await startClient(mx);
  return { mx, room, request: vi.spyOn(mx, 'members') };
};

describe('lazy member snapshots', () => {
  it.each([false, true])(
    'shows the saved list during one refresh (encrypted: %s)',
    async (encrypted) => {
      const { mx, room, request } = await setup();
      if (encrypted) vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      await mx.store.setOutOfBandMembers(id, [member(old), member('@other:example.org')]);
      let respond!: (snapshot: Awaited<ReturnType<typeof mx.members>>) => void;
      request.mockReturnValue(
        new Promise((resolve) => {
          respond = resolve;
        })
      );
      const loading = room.loadMembersIfNeeded();
      const again = room.loadMembersIfNeeded();
      await vi.waitFor(() => expect(room.getMember(old)?.membership).toBe('join'));
      expect(request).toHaveBeenCalledTimes(1);
      room.currentState.setStateEvents([new MatrixEvent(member('@other:example.org', 'leave'))]);
      respond({ chunk: [member(me), member(bot), member('@other:example.org')] });
      await Promise.all([loading, again]);
      expect(joinedModelCandidates(mx, room)).toEqual([bot]);
      expect(room.getMember('@other:example.org')?.membership).toBe('leave');
      expect(room.getMember(old)).toBeNull();
      expect((await mx.store.getOutOfBandMembers(id))?.map((e) => e.state_key)).toEqual([bot]);
      await room.loadMembersIfNeeded();
      expect(request).toHaveBeenCalledTimes(1);
      closeClient(mx);
    }
  );

  it('refreshes a watched room immediately, even when a departure is the only change', async () => {
    const { mx, room, request } = await setup();
    request
      .mockResolvedValueOnce({ chunk: [member(me), member(old), member(bot)] })
      .mockResolvedValue({ chunk: [member(me), member(bot)] });
    await room.loadMembersIfNeeded();
    const held = room.getMember(bot);
    const read = vi.fn(() => room.getJoinedMembers().map((m) => m.userId));
    const stop = watchMemberList(room, read);
    room.resetLiveTimeline('before', 'after');
    await vi.waitFor(() => expect(read).toHaveReturnedWith([me, bot]));
    expect(room.getMember(bot)).toBe(held);
    expect(room.currentState.clone().getMember(old)).toBeNull();
    stop();
    closeClient(mx);
  });

  it('defers an idle gap and retries a failed refresh without losing members', async () => {
    const { mx, room, request } = await setup();
    request
      .mockResolvedValueOnce({ chunk: [member(me), member(old)] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ chunk: [member(me), member(bot)] });
    await room.loadMembersIfNeeded();
    room.resetLiveTimeline('before', 'after');
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);
    await room.loadMembersIfNeeded().catch(() => undefined);
    expect(request).toHaveBeenCalledTimes(2);
    expect(room.getMember(old)?.membership).toBe('join');
    expect(joinedModelCandidates(mx, room)).toEqual([]);
    await vi.waitFor(() => expect(room.getMember(old)).toBeNull());
    expect(joinedModelCandidates(mx, room)).toEqual([bot]);
    closeClient(mx);
  });
});
