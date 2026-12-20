import { ClientEvent, createClient, EventType, MemoryStore, SyncState } from 'matrix-js-sdk';
import type { SyncCryptoChanges } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { expect, it, vi } from 'vitest';
import { defined } from '../../../test/utils/defined';

const USER = '@test:example.org';
const ROOM = '!room:example.org';

const setup = async () => {
  const polls: { url: URL; signal?: AbortSignal | null; answer: (response: Response) => void }[] =
    [];
  const store = new MemoryStore();
  const client = createClient({
    baseUrl: 'https://example.org',
    userId: USER,
    accessToken: 'token',
    store,
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/versions')) return Response.json({ versions: ['v1.11'] });
      if (url.pathname.endsWith('/filter')) return Response.json({ filter_id: 'test-filter' });
      if (!url.pathname.endsWith('/sync')) return Response.json({});
      if (!url.searchParams.has('since')) {
        return Response.json({ next_batch: 'initial', rooms: { join: { [ROOM]: {} } } });
      }
      // Deliberately let a superseded transport finish late, like a suspended WebView can.
      return new Promise((answer) => polls.push({ url, signal: init?.signal, answer }));
    },
  });
  const processSyncChanges = vi.fn(async ({ toDeviceEvents }: SyncCryptoChanges) =>
    toDeviceEvents.map((message) => ({ message, encryptionInfo: null }))
  );
  // Inject only the crypto backend boundary; the client uses the real SDK sync loop.
  Object.assign(client, {
    cryptoBackend: { processSyncChanges, onSyncCompleted: vi.fn(), stop: vi.fn() },
  });
  await client.startClient({ pollTimeout: 30_000 });
  const poll = (index: number, timeout = 1000) =>
    vi.waitFor(() => defined(polls[index], `sync ${index}`), { timeout });
  return { client, poll, store, processSyncChanges };
};

it('wakes a quiet sync with the same parameters and applies its state before releasing the barrier', async () => {
  const { client, poll } = await setup();
  try {
    const old = await poll(0);
    const expected = new URL(old.url);
    expect(expected.searchParams.get('timeout')).toBe('30000');
    expected.searchParams.set('timeout', '0');
    const barrier = client.requestFreshSync(new AbortController().signal);
    expect(old.signal?.aborted).toBe(true);
    const fresh = await poll(1);
    expect(fresh.url.href).toBe(expected.href);
    old.answer(Response.json({ next_batch: 'too-old' }));
    fresh.answer(
      Response.json({
        next_batch: 'foreground',
        rooms: {
          join: {
            [ROOM]: {
              state: {
                events: [
                  {
                    event_id: '$join-rules',
                    sender: USER,
                    origin_server_ts: 1,
                    type: EventType.RoomJoinRules,
                    state_key: '',
                    content: { join_rule: 'public' },
                  },
                ],
              },
            },
          },
        },
      })
    );
    await expect(barrier).resolves.toBe(true);
    expect(client.getRoom(ROOM)?.getJoinRule()).toBe('public');
    const next = await poll(2);
    expect(next.url.searchParams.get('since')).toBe('foreground');
    expect(next.url.searchParams.get('timeout')).toBe('30000');
    client.stopClient();
    expect(next.signal?.aborted).toBe(true);
  } finally {
    client.stopClient();
  }
});

it('does not release for buffered processing or failed sync, but does after SDK recovery', async () => {
  const { client, poll, store } = await setup();
  try {
    let finishPersisting!: () => void;
    const persisting = new Promise<void>((resolve) => {
      finishPersisting = resolve;
    });
    const old = await poll(0);
    const committing = vi.spyOn(store, 'setSyncData').mockReturnValueOnce(persisting);
    old.answer(Response.json({ next_batch: 'buffered' }));
    await vi.waitFor(() => expect(committing).toHaveBeenCalledOnce());
    const applied = vi.fn();
    const barrier = client.requestFreshSync(new AbortController().signal);
    void barrier.then(applied);
    finishPersisting();
    const fresh = await poll(1);
    expect(fresh.url.searchParams.get('since')).toBe('buffered');
    expect(fresh.url.searchParams.get('timeout')).toBe('0');
    expect(applied).not.toHaveBeenCalled();
    fresh.answer(Response.json({ errcode: 'M_UNKNOWN' }, { status: 503 }));
    await vi.waitFor(() => expect(client.getSyncState()).toBe(SyncState.Reconnecting));
    expect(applied).not.toHaveBeenCalled();
    const recovered = await poll(2, 7500);
    expect(recovered.url.searchParams.get('timeout')).toBe('0');
    recovered.answer(Response.json({ next_batch: 'after-recovery' }));
    await expect(barrier).resolves.toBe(true);
    expect(client.getSyncStateData()?.nextSyncToken).toBe('after-recovery');
  } finally {
    client.stopClient();
  }
}, 10_000);

it('cancels freshness independently of the sync and on SDK stop', async () => {
  const { client, poll } = await setup();
  try {
    await poll(0);
    const owner = new AbortController();
    const pending = client.requestFreshSync(owner.signal);
    const fresh = await poll(1);
    owner.abort();
    await expect(pending).resolves.toBe(false);
    expect(fresh.signal?.aborted).toBe(false);
    fresh.answer(Response.json({ next_batch: 'after-abort' }));
    const ordinary = await poll(2);
    expect(ordinary.url.searchParams.get('timeout')).toBe('30000');
    const stopped = client.requestFreshSync(new AbortController().signal);
    await poll(3);
    const states: SyncState[] = [];
    client.on(ClientEvent.Sync, (state) => states.push(state));
    client.stopClient();
    await expect(stopped).resolves.toBe(false);
    await vi.waitFor(() => expect(states).toContain(SyncState.Stopped));
  } finally {
    client.stopClient();
  }
});

it.each(['device changes', 'joined-room events'])(
  'fails freshness on an apply error in %s without stopping sync',
  async (failure) => {
    const { client, poll, processSyncChanges } = await setup();
    try {
      await poll(0);
      const error = new Error('Apply failed');
      if (failure === 'device changes') processSyncChanges.mockRejectedValueOnce(error);
      else
        vi.spyOn(defined(client.getRoom(ROOM), 'room'), 'addLiveEvents').mockRejectedValueOnce(
          error
        );
      const barrier = client.requestFreshSync(new AbortController().signal);
      (await poll(1)).answer(
        Response.json({
          next_batch: 'apply-failed',
          ...(failure === 'device changes'
            ? { device_lists: { changed: [USER] } }
            : { rooms: { join: { [ROOM]: {} } } }),
        })
      );
      const next = await poll(2);
      expect(next.url.searchParams.get('since')).toBe('apply-failed');
      expect(next.url.searchParams.get('timeout')).toBe('30000');
      await expect(barrier).resolves.toBe(false);
    } finally {
      client.stopClient();
    }
  }
);

it.each([false, true])(
  'keeps freshness pending for legitimate to-device retries (exhausted: %s)',
  async (exhausted) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, poll, processSyncChanges } = await setup();
    try {
      await poll(0);
      const applied = vi.fn();
      const barrier = client.requestFreshSync(new AbortController().signal);
      void barrier.then(applied);
      const batch = {
        next_batch: 'with-message',
        to_device: { events: [{ type: 'io.mindroom.test', sender: USER, content: {} }] },
      };
      const delays = exhausted ? [1000, 2000, 4000, 8000, 16_000, 32_000] : [1000];
      let request = await poll(1);
      for (const [index, delay] of delays.entries()) {
        processSyncChanges.mockRejectedValueOnce(new Error('Could not process to-device message'));
        request.answer(Response.json(batch));
        await vi.advanceTimersByTimeAsync(delay);
        request = await poll(index + 2);
        expect(request.url.searchParams.get('since')).toBe('initial');
        expect(applied).not.toHaveBeenCalled();
      }
      if (exhausted) processSyncChanges.mockRejectedValueOnce(new Error('Retries exhausted'));
      request.answer(Response.json(batch));
      const next = await poll(delays.length + 2);
      expect(next.url.searchParams.get('since')).toBe('with-message');
      next.answer(Response.json({ next_batch: 'caught-up' }));
      await expect(barrier).resolves.toBe(!exhausted);
    } finally {
      client.stopClient();
      vi.useRealTimers();
    }
  }
);
