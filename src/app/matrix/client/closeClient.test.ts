import { createClient, MemoryStore } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  closeClient,
  isClientClosed,
  isClientDeactivated,
  markClientClosed,
  markClientDeactivated,
  onClientClose,
  onClientDeactivate,
} from './closeClient';

describe('closeClient', () => {
  it('deactivates the account once while keeping the transport open until close', () => {
    const client = createClient({ baseUrl: 'https://matrix.example' });
    const calls: string[] = [];
    onClientDeactivate(client, () => calls.push('deactivate'));
    onClientClose(client, () => calls.push('close'));

    markClientDeactivated(client);
    onClientDeactivate(client, () => calls.push('late'));
    expect(isClientDeactivated(client)).toBe(true);
    expect(isClientClosed(client)).toBe(false);
    expect(calls).toEqual(['deactivate', 'late']);

    markClientClosed(client);
    expect(calls).toEqual(['deactivate', 'late', 'close']);
  });

  it('marks both phases before deactivation hooks run during a direct close', () => {
    const client = createClient({ baseUrl: 'https://matrix.example' });
    const calls: string[] = [];
    onClientClose(client, () => calls.push('close'));
    const unsubscribe = onClientClose(client, () => calls.push('cancelled'));
    onClientDeactivate(client, () => {
      expect(isClientDeactivated(client)).toBe(true);
      expect(isClientClosed(client)).toBe(true);
      unsubscribe();
      onClientClose(client, () => calls.push('late'));
      calls.push('deactivated');
    });

    markClientClosed(client);
    expect(calls).toEqual(['late', 'deactivated', 'close']);
  });

  it('stops the client and then closes its sync store', () => {
    const calls: string[] = [];
    const client = {
      stopClient: vi.fn(() => calls.push('stop')),
      store: { destroy: vi.fn(async () => void calls.push('close store')) },
    };

    expect(isClientClosed(client as never)).toBe(false);
    closeClient(client as never);

    expect(isClientClosed(client as never)).toBe(true);
    expect(calls).toEqual(['stop', 'close store']);
  });

  it('does not call a hook that unsubscribed before close', () => {
    const client = createClient({ baseUrl: 'https://matrix.example' });
    const stop = vi.fn();
    const unsubscribe = onClientClose(client, stop);
    unsubscribe();
    unsubscribe();
    closeClient(client);
    expect(stop).not.toHaveBeenCalled();
  });

  it('marks the client closed and runs its hooks once without touching the runtime or store', () => {
    const destroy = vi.fn();
    const stopClient = vi.fn();
    const client = { stopClient, store: { destroy } } as never;
    const hook = vi.fn(() => expect(isClientClosed(client)).toBe(true));
    onClientClose(client, hook);

    markClientClosed(client);
    markClientClosed(client);

    expect(hook).toHaveBeenCalledOnce();
    expect(stopClient).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('runs hooks registered during or after close immediately and only once', () => {
    const client = createClient({ baseUrl: 'https://matrix.example' });
    const during = vi.fn();
    const after = vi.fn();
    onClientClose(client, () => {
      onClientClose(client, during);
      expect(during).toHaveBeenCalledOnce();
    });
    closeClient(client);
    const unsubscribe = onClientClose(client, after);
    expect(after).toHaveBeenCalledOnce();
    unsubscribe();
    closeClient(client);
    expect(during).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
  });

  it('first stops what listens to the client from outside it, once', () => {
    const calls: string[] = [];
    const client = { stopClient: vi.fn(() => calls.push('stop')), store: {} };
    onClientClose(client as never, () => calls.push('page listener'));
    onClientClose(client as never, () => calls.push('store listener'));

    closeClient(client as never);
    closeClient(client as never);

    expect(calls).toEqual(['page listener', 'store listener', 'stop', 'stop']);
  });

  it('logs a store that fails to close instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failure = new Error('blocked');
    const client = {
      stopClient: vi.fn(),
      store: { destroy: vi.fn(async () => Promise.reject(failure)) },
    };

    expect(() => closeClient(client as never)).not.toThrow();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[client] could not close the sync store', failure)
    );
    warn.mockRestore();
  });

  it('sends no first /sync when the client closes while its sync starts', async () => {
    // The sync start awaits the push rules and the filter before it sends the first /sync. A
    // close in that window used to send it anyway, with the stopped client's aborted signal, and
    // nothing awaited its rejection: an uncaught "signal is aborted without reason".
    let answerFilter!: () => void;
    const filterHeld = new Promise<void>((resolve) => {
      answerFilter = resolve;
    });
    const requested: string[] = [];
    const json = (body: object) =>
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const { pathname } = new URL(String(input));
      requested.push(pathname);
      if (init?.signal?.aborted) throw init.signal.reason;
      if (pathname.endsWith('/filter')) {
        await filterHeld;
        return json({ filter_id: 'filter-1' });
      }
      if (pathname.endsWith('/versions')) return json({ versions: ['v1.11'] });
      if (pathname.endsWith('/pushrules/')) return json({ global: {} });
      return json({});
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    const client = createClient({
      baseUrl: 'https://matrix.example',
      userId: '@reader:example',
      deviceId: 'DEVICE',
      accessToken: 'token',
      fetchFn,
    });
    try {
      await client.startClient({ lazyLoadMembers: true });
      await vi.waitFor(() => expect(requested.some((path) => path.endsWith('/filter'))).toBe(true));

      closeClient(client);
      answerFilter();
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });

      expect(requested.filter((path) => path.endsWith('/sync'))).toEqual([]);
      expect(rejections).toEqual([]);
    } finally {
      answerFilter();
      process.off('unhandledRejection', onRejection);
    }
  });

  it('leaves no uncaught error when the key backup answers after the close', async () => {
    // The Rust crypto backend checks the server's key backup in the background as it starts. An
    // account switch can close the client before the server answers; the check then went on with
    // the closed crypto machine: an uncaught "null pointer passed to rust".
    let answerBackup!: () => void;
    const backupHeld = new Promise<void>((resolve) => {
      answerBackup = resolve;
    });
    let backupAsked = false;
    const json = (body: object, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    const fetchFn = async (input: RequestInfo | URL): Promise<Response> => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/room_keys/version')) {
        backupAsked = true;
        await backupHeld;
        return json({ errcode: 'M_NOT_FOUND', error: 'No current backup version' }, 404);
      }
      if (pathname.endsWith('/keys/upload')) return json({ one_time_key_counts: {} });
      if (pathname.endsWith('/keys/query')) return json({ device_keys: {} });
      return json({});
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    const client = createClient({
      baseUrl: 'https://matrix.example',
      userId: '@reader:example',
      deviceId: 'DEVICE',
      accessToken: 'token',
      store: new MemoryStore(),
      fetchFn,
    });
    try {
      await client.initRustCrypto({ useIndexedDB: false });
      await vi.waitFor(() => expect(backupAsked).toBe(true));

      closeClient(client);
      answerBackup();
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });

      expect(rejections).toEqual([]);
    } finally {
      answerBackup();
      process.off('unhandledRejection', onRejection);
    }
  });
});
