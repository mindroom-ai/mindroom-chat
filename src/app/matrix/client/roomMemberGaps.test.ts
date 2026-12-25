// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { _createAndReEmitRoom } from 'matrix-js-sdk/lib/sync';
import { useRoomMembers } from '../hooks/useRoomMembers';
import { useMemberListSettled } from '../hooks/useMemberListSettled';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { IndexedDBStore } from 'matrix-js-sdk/lib/store/indexeddb';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCommandCatalogController } from '../../composer/commands/commandCatalogController';
import { matrixInstallation } from '../../computer/useRoomMindroomServer';
import { getModelController, disposeModelController } from '../../models/modelController';
import { discoverHttpPeer } from '../matrixHttpPeer';
import { joinedModelCandidates } from '../runtimeDeviceTrust';
import { startClient } from './clientSyncPolicy';
import { refreshStaleMembers, watchMemberList } from './roomMemberGaps';
import { closeClient } from './closeClient';

const me = '@reader:example.org';
const bot = '@mindroom_helper:example.org';
const old = '@old:example.org';
const id = '!room:example.org';
const refreshCall = [
  'GET',
  `/rooms/${encodeURIComponent(id)}/members`,
  {},
  undefined,
  { localTimeoutMs: 30_000 },
];
const member = (user: string, membership = 'join') => ({
  room_id: id,
  event_id: `$${user}${membership}`,
  type: 'm.room.member',
  state_key: user,
  sender: user,
  origin_server_ts: 1,
  content: { membership, displayname: membership === 'join' ? 'Ari' : undefined },
});
const setup = async (store: MemoryStore = new MemoryStore(), fetchFn?: typeof fetch) => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: me,
    fetchFn,
    store,
    timelineSupport: true,
  });
  if (store instanceof IndexedDBStore) await store.startup();
  vi.spyOn(mx, 'startClient').mockResolvedValue();
  const room = _createAndReEmitRoom(mx, id, { lazyLoadMembers: true });
  room.currentState.setStateEvents([new MatrixEvent(member(me))]);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  await startClient(mx);
  mx.clientRunning = true;
  clients.push(mx);
  return { mx, room, request: vi.spyOn(mx.http, 'authedRequest') };
};

const clients: ReturnType<typeof createClient>[] = [];
afterEach(() => {
  clients.splice(0).forEach(closeClient);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const pending = () => {
  let respond!: (snapshot: Awaited<ReturnType<Room['client']['members']>>) => void;
  const promise = new Promise<Awaited<ReturnType<Room['client']['members']>>>((resolve) => {
    respond = resolve;
  });
  return { promise, respond };
};

describe('lazy member snapshots', () => {
  it.each(['watch', 'peer'])(
    'keeps installation scans local until a single room is used (%s)',
    async (use) => {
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
        })
      );
      for (const r of rooms) matrixInstallation(mx, r, r.roomId);
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();
      if (use === 'watch') {
        const stop = watchMemberList(room);
        await vi.waitFor(() => expect(request.mock.calls).toEqual([refreshCall]));
        stop();
      } else {
        await expect(
          discoverHttpPeer(mx, { scope: 'room', roomId: id }, new AbortController().signal)
        ).rejects.toThrow('No trusted MindRoom Matrix HTTP peer');
        expect(request.mock.calls).toEqual([refreshCall]);
      }
    }
  );

  it.each(['model', 'command'])(
    'refreshes only when %s discovery probes the room',
    async (kind) => {
      const { mx, room, request } = await setup();
      await mx.store.setOutOfBandMembers(id, []);
      request.mockResolvedValue({ chunk: [member(me), member(bot)] });
      vi.spyOn(mx, 'getCrypto').mockReturnValue({
        getUserDeviceInfo: async () => new Map(),
      } as never);
      await room.loadMembersIfNeeded();
      joinedModelCandidates(mx, room);
      await Promise.resolve();
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();
      const stop =
        kind === 'model'
          ? getModelController(mx).subscribe(room, undefined, () => undefined)
          : getCommandCatalogController(mx).subscribe(room, () => undefined);
      try {
        await vi.waitFor(() => expect(request.mock.calls).toEqual([refreshCall]));
      } finally {
        stop();
        disposeModelController(mx);
      }
    }
  );

  it('repairs saved sync and out-of-band joins in memory after each restart', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const indexedDB = new IDBFactory();
    const seed = new IndexedDBStore({ indexedDB });
    await setup(seed);
    const synced = '@synced:example.org';
    const saved = {
      summary: { 'm.heroes': [] },
      ephemeral: { events: [] },
      account_data: { events: [] },
      unread_notifications: {},
      state: { events: [member(synced)] },
      timeline: { events: [], prev_batch: 'p' },
    };
    await seed.setSyncData({
      next_batch: 'saved',
      account_data: { events: [] },
      rooms: { join: { [id]: saved }, invite: {}, leave: {}, knock: {} },
    });
    await seed.save(true);
    await seed.setOutOfBandMembers(id, [member(old)]);
    for (let launch = 0; launch < 2; launch += 1) {
      const store = new IndexedDBStore({ indexedDB });
      const { room, request } = await setup(store);
      const sync = await store.getSavedSync();
      const events = sync?.roomsData.join[id]?.state?.events ?? [];
      room.currentState.setStateEvents(events.map((e) => new MatrixEvent({ ...e, room_id: id })));
      await expect(room.loadMembersIfNeeded()).resolves.toBe(false);
      expect(room.getMember(synced)?.isOutOfBand()).toBe(false);
      expect(room.getMember(old)?.isOutOfBand()).toBe(true);
      expect(room.getJoinedMembers().map((m) => m.userId)).toEqual([me, synced, old]);
      request.mockResolvedValue({
        chunk: [member(me), member(synced, 'leave'), member(old, 'leave'), member(bot)],
      });
      refreshStaleMembers(room);
      await vi.waitFor(() =>
        expect(room.getJoinedMembers().map((m) => m.userId)).toEqual([me, bot])
      );
      expect(request.mock.calls).toEqual([refreshCall]);
    }
  });

  it('refreshes the mounted member list from cache and again across a gap', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    const first = pending();
    request.mockReturnValueOnce(first.promise).mockResolvedValue({ chunk: [member(bot, 'leave')] });
    const list = renderHook(() =>
      useRoomMembers(mx, id)
        .filter((m) => m.membership === 'join')
        .map((m) => m.userId)
    );
    await waitFor(() => expect(list.result.current).toEqual([me, old]));
    expect(request.mock.calls).toEqual([refreshCall]);
    const settled = renderHook(() => useMemberListSettled(room));
    expect(settled.result.current).toBe(true);
    await act(async () => first.respond({ chunk: [member(old, 'leave'), member(bot)] }));
    expect(list.result.current).toEqual([me, bot]);
    await act(async () => room.resetLiveTimeline('before', 'after'));
    expect(list.result.current).toEqual([me]);
    expect(settled.result.current).toBe(true);
    expect(request.mock.calls).toEqual([refreshCall, refreshCall]);
    list.unmount();
    settled.unmount();
    await act(async () => room.resetLiveTimeline('before', 'after'));
    expect(request).toHaveBeenCalledTimes(2);

    const onlySettled = renderHook(() => useMemberListSettled(room));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    onlySettled.unmount();
  });

  it('aborts a hung refresh at 30 seconds and repairs the list after backoff', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockResolvedValue(Response.json({ chunk: [member(bot)] }));
    const { mx, room, request } = await setup(undefined, fetchFn);
    request.mockRestore();
    await mx.store.setOutOfBandMembers(id, []);
    await room.loadMembersIfNeeded();
    vi.useFakeTimers();
    try {
      refreshStaleMembers(room);
      await vi.advanceTimersByTimeAsync(29_999);
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(init?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(init?.signal?.aborted).toBe(true);
      expect(String(url)).toBe(
        `https://example.org/_matrix/client/v3/rooms/${encodeURIComponent(id)}/members`
      );
      refreshStaleMembers(room);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchFn).toHaveBeenCalledOnce();
      refreshStaleMembers(room);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(room.getMember(bot)?.membership).toBe('join');
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off even when a gap lands during a failed refresh', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, []);
    await room.loadMembersIfNeeded();
    const first = pending();
    request
      .mockReturnValueOnce(
        first.promise.then(() => {
          throw new Error('offline');
        })
      )
      .mockResolvedValue({ chunk: [] });
    refreshStaleMembers(room);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    room.resetLiveTimeline('before', 'after');
    first.respond({ chunk: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).toHaveBeenCalledOnce();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    refreshStaleMembers(room);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  });

  it('waits for later cached members when the first member triggers a gap refresh', async () => {
    const { mx, room, request } = await setup();
    const saved = pending();
    vi.spyOn(mx.store, 'getOutOfBandMembers').mockReturnValueOnce(
      saved.promise.then(({ chunk }) => chunk ?? null)
    );
    request.mockResolvedValue({ chunk: [member(bot), member(old, 'leave')] });
    const loading = room.loadMembersIfNeeded();
    room.resetLiveTimeline('before', 'after');
    room.once(RoomStateEvent.Members, () => refreshStaleMembers(room));
    saved.respond({ chunk: [member(bot), member(old)] });
    await expect(loading).resolves.toBe(false);
    await vi.waitFor(() => expect(room.getMember(old)?.membership).toBe('leave'));
    expect(request.mock.calls).toEqual([refreshCall]);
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
    expect(request).toHaveBeenCalledOnce();
    const stop = watchMemberList(room);
    await vi.waitFor(() => expect(room.getMember(bot)?.membership).toBe('join'));
    expect(request).toHaveBeenCalledTimes(2);
    stop();
  });

  it('never sends encryption through a failing refresh', async () => {
    const { room, request } = await setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    request
      .mockResolvedValueOnce({ chunk: [member(me), member(bot)] })
      .mockRejectedValue(new Error('429'));
    await room.loadMembersIfNeeded();
    const stop = watchMemberList(room);
    room.resetLiveTimeline('before', 'after');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await expect(room.getEncryptionTargetMembers()).resolves.toHaveLength(2);
    await expect(room.getEncryptionTargetMembers()).resolves.toHaveLength(2);
    refreshStaleMembers(room);
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    refreshStaleMembers(room);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    stop();
  });

  it('resolves the saved list offline', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    request.mockRejectedValue(new Error('offline'));
    const stop = watchMemberList(room);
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

  it('adds a missing bot without writing the store or overriding sync or our own membership', async () => {
    const { mx, room, request } = await setup();
    await mx.store.setOutOfBandMembers(id, [member(old)]);
    const { promise, respond } = pending();
    request.mockReturnValue(promise);
    const write = vi.spyOn(mx.store, 'setOutOfBandMembers');
    const clear = vi.spyOn(mx.store, 'clearOutOfBandMembers');
    await Promise.all([room.loadMembersIfNeeded(), room.loadMembersIfNeeded()]);
    refreshStaleMembers(room);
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
    await vi.waitFor(() => expect(joinedModelCandidates(mx, room)).toEqual([bot]));
    expect(write).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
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
    joinedModelCandidates(mx, room);
    await Promise.resolve();
    expect(request).toHaveBeenCalledOnce();
    refreshStaleMembers(room);
    await vi.waitFor(() => expect(room.getJoinedMemberCount()).toBe(1));
    expect(room.getMember(old)?.membership).toBe('leave');
    expect(room.getMember(me)?.name).toBe('Ari');
    expect(request).toHaveBeenLastCalledWith(...refreshCall);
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
      refreshStaleMembers(room);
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
