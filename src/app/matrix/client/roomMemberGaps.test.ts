import { ClientEvent, createClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  content: { membership, displayname: membership === 'join' ? 'Ari' : undefined },
});
const setup = async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: me, store: new MemoryStore() });
  vi.spyOn(mx, 'startClient').mockResolvedValue();
  const room = new Room(id, mx, me, { lazyLoadMembers: true, timelineSupport: true });
  room.currentState.setStateEvents([new MatrixEvent(member(me))]);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  await startClient(mx);
  mx.clientRunning = true;
  clients.push(mx);
  return { mx, room, request: vi.spyOn(mx, 'members') };
};

const clients: ReturnType<typeof createClient>[] = [];
afterEach(() => {
  clients.splice(0).forEach(closeClient);
  vi.restoreAllMocks();
});
const pending = () => {
  let respond!: (snapshot: Awaited<ReturnType<Room['client']['members']>>) => void;
  const promise = new Promise<Awaited<ReturnType<Room['client']['members']>>>((resolve) => {
    respond = resolve;
  });
  return { promise, respond };
};

describe('lazy member snapshots', () => {
  it('hydrates cached rooms without a request until one is watched', async () => {
    const { mx, room, request } = await setup();
    request.mockResolvedValue({ chunk: [] });
    const rooms = [
      room,
      ...['!two:example.org', '!three:example.org'].map((roomId) => {
        const other = new Room(roomId, mx, me, { lazyLoadMembers: true });
        other.updateMyMembership('join');
        mx.store.storeRoom(other);
        mx.emit(ClientEvent.Room, other);
        return other;
      }),
    ];
    await Promise.all(
      rooms.map(async (r) => {
        await mx.store.setOutOfBandMembers(r.roomId, []);
        await r.loadMembersIfNeeded();
        joinedModelCandidates(mx, r, 'cached');
      })
    );
    expect(request).not.toHaveBeenCalled();
    const stop = watchMemberList(room, () => undefined);
    await vi.waitFor(() => expect(request.mock.calls).toEqual([[id]]));
    stop();
  });

  it('finishes an SDK load across a gap, then refreshes it', async () => {
    const { room, request } = await setup();
    const { promise, respond } = pending();
    request.mockReturnValueOnce(promise).mockResolvedValue({ chunk: [member(me), member(bot)] });
    const loading = room.loadMembersIfNeeded();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    room.resetLiveTimeline('before', 'after');
    respond({ chunk: [member(me)] });
    await expect(loading).resolves.toBe(true);
    await vi.waitFor(() => expect(room.getMember(bot)?.membership).toBe('join'));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('never sends encryption through a failing refresh', async () => {
    const { room, request } = await setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    request
      .mockResolvedValueOnce({ chunk: [member(me), member(bot)] })
      .mockRejectedValue(new Error('429'));
    await room.loadMembersIfNeeded();
    const stop = watchMemberList(room, () => undefined);
    room.resetLiveTimeline('before', 'after');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await expect(room.getEncryptionTargetMembers()).resolves.toHaveLength(2);
    await expect(room.getEncryptionTargetMembers()).resolves.toHaveLength(2);
    joinedModelCandidates(room.client, room);
    expect(request).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    joinedModelCandidates(room.client, room);
    expect(request).toHaveBeenCalledTimes(3);
    stop();
  });

  it('resolves the saved list offline', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    request.mockRejectedValue(new Error('offline'));
    const stop = watchMemberList(room, () => undefined);
    await expect(room.loadMembersIfNeeded()).resolves.toBe(false);
    expect(room.getMember(old)?.membership).toBe('join');
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    stop();
  });

  it('does not settle encrypted members from the saved list', async () => {
    const { mx, room, request } = await setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    const { promise, respond } = pending();
    request.mockReturnValue(promise);
    const load = room.loadMembersIfNeeded();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(room.membersLoaded()).toBe(false);
    respond({ chunk: [member(me), member(bot)] });
    await load;
    expect(room.membersLoaded()).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  });

  it('adds a missing bot to the saved list without overriding sync or our own membership', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    const { promise, respond } = pending();
    request.mockReturnValue(promise);
    await Promise.all([room.loadMembersIfNeeded(), room.loadMembersIfNeeded()]);
    joinedModelCandidates(mx, room);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    room.currentState.setStateEvents([new MatrixEvent(member(old, 'leave'))]);
    respond({
      chunk: [
        member(me, 'leave'),
        member(old),
        member(bot),
        member('@unknown:example.org', 'leave'),
      ],
    });
    await vi.waitFor(async () =>
      expect((await mx.store.getOutOfBandMembers(id))?.map((e) => e.state_key)).toEqual([bot])
    );
    expect(joinedModelCandidates(mx, room)).toEqual([bot]);
    expect(room.getMember(old)?.membership).toBe('leave');
    expect(room.getMember('@unknown:example.org')).toBeNull();
    expect(request).toHaveBeenCalledOnce();
  });

  it('defers idle gaps and applies real departures with correct counts and names', async () => {
    const { room, mx, request } = await setup();
    request
      .mockResolvedValueOnce({ chunk: [member(me), member(old)] })
      .mockResolvedValue({ chunk: [member(me), member(old, 'leave')] });
    await room.loadMembersIfNeeded();
    expect(room.getJoinedMemberCount()).toBe(2);
    room.resetLiveTimeline('before', 'after');
    await Promise.resolve();
    expect(request).toHaveBeenCalledOnce();
    joinedModelCandidates(mx, room, 'cached');
    expect(request).toHaveBeenCalledOnce();
    joinedModelCandidates(mx, room);
    await vi.waitFor(() => expect(room.getJoinedMemberCount()).toBe(1));
    expect(room.getMember(old)?.membership).toBe('leave');
    expect(room.getMember(me)?.name).toBe('Ari');
    expect(request).toHaveBeenLastCalledWith(id);
  });

  it.each(['leave', 'stop'])(
    'follows a gap during a refresh and ignores the result after %s',
    async (end) => {
      const { room, mx, request } = await setup();
      await mx.store.setOutOfBandMembers(id, []);
      const { promise, respond } = pending();
      const next = pending();
      request.mockReturnValueOnce(promise).mockReturnValue(next.promise);
      await room.loadMembersIfNeeded();
      joinedModelCandidates(mx, room);
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      room.resetLiveTimeline('before', 'after');
      expect(request).toHaveBeenCalledOnce();
      respond({ chunk: [member(me), member(old)] });
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      if (end === 'leave') room.updateMyMembership('leave');
      else mx.stopClient();
      next.respond({ chunk: [member(me), member(bot)] });
      await next.promise;
      expect(room.getMember(bot)).toBeNull();
    }
  );
});
