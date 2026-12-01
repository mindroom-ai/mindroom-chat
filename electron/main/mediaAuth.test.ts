import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipcMainMock = vi.hoisted(() => ({
  on: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: ipcMainMock,
}));

import { APP_ORIGIN } from './bundleProtocol';
import {
  createMediaAuth,
  installMediaAuth,
  type MediaRequest,
  type MediaSessionReply,
} from './mediaAuth';

const makeReq = (overrides: Partial<MediaRequest> = {}): MediaRequest => ({
  id: 1,
  url: 'https://hs.example/_matrix/client/v1/media/download/hs.example/abc',
  method: 'GET',
  authorization: undefined,
  fromMainFrameOf: 10,
  ...overrides,
});

describe('createMediaAuth', () => {
  it('authorizes GET media requests for the window active session homeserver', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example', userId: '@a:hs', accessToken: 'tok-a' });

    expect(auth.authorize(makeReq())).toBe('Bearer tok-a');
    expect(
      auth.authorize(
        makeReq({
          id: 2,
          url: 'https://hs.example/_matrix/client/v1/media/thumbnail/hs.example/abc?width=64',
        })
      )
    ).toBe('Bearer tok-a');
  });

  it('refuses another origin, another base path on the same origin, and paths only containing the media path', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example/matrix', userId: '@a:hs', accessToken: 'tok-a' });

    expect(
      auth.authorize(
        makeReq({
          id: 1,
          url: 'https://hs.example/matrix/_matrix/client/v1/media/download/hs.example/abc',
        })
      )
    ).toBe('Bearer tok-a');
    expect(
      auth.authorize(
        makeReq({
          id: 2,
          url: 'https://other.example/matrix/_matrix/client/v1/media/download/hs.example/abc',
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 3,
          url: 'https://hs.example/other/_matrix/client/v1/media/download/hs.example/abc',
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 4,
          url: 'https://hs.example/matrix/proxy/_matrix/client/v1/media/download/hs.example/abc',
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 5,
          url: 'https://hs.example/matrix/_matrix/client/v1/media/download-extra/abc',
        })
      )
    ).toBeUndefined();
  });

  it('refuses ambiguous media paths (encoded slashes/backslashes/dots, dot segments, wrong route shape) and allows optional filename', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example/base', userId: '@a:hs', accessToken: 'tok-a' });

    expect(
      auth.authorize(
        makeReq({
          id: 1,
          url: 'https://hs.example/base/_matrix/client/v1/media/download/hs.example/abc/photo.png',
        })
      )
    ).toBe('Bearer tok-a');

    const refused = [
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/a%2fb',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/a%2Fb',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/a%5cb',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/a%5Cb',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/%2e%2e/other',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/%2E/other',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/id/../other',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/./id',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/id\\evil',
      'https://hs.example/base/_matrix/client/v1/media/download',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example/id/name/extra',
      'https://hs.example/base/_matrix/client/v1/media/thumbnail/hs.example/id/name.png',
      'https://hs.example/base/_matrix/client/v1/media/thumbnail/hs.example/id/name.png?width=64',
      'https://hs.example/base/_matrix/client/v1/media/download/hs.example//id',
      'https://hs.example/other/../base/_matrix/client/v1/media/download/hs.example/id',
    ];
    refused.forEach((url, idx) => {
      expect(auth.authorize(makeReq({ id: 20 + idx, url })), url).toBeUndefined();
    });
  });

  it('refuses non-GET methods such as POST and OPTIONS', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example', userId: '@a:hs', accessToken: 'tok-a' });

    expect(auth.authorize(makeReq({ id: 1, method: 'POST' }))).toBeUndefined();
    expect(auth.authorize(makeReq({ id: 2, method: 'OPTIONS' }))).toBeUndefined();
  });

  it('never answers or strips a request that already carries Authorization', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example', userId: '@a:hs', accessToken: 'tok-a' });

    const syncReq = makeReq({
      id: 1,
      url: 'https://hs.example/_matrix/client/v3/sync',
      authorization: 'Bearer sdk-tok',
    });
    expect(auth.authorize(syncReq)).toBeUndefined();
    auth.redirected(1);
    expect(auth.ownedHeaderToRemove(syncReq)).toBe(false);

    const explicitMediaReq = makeReq({
      id: 2,
      authorization: 'Bearer account-b-explicit',
    });
    expect(auth.authorize(explicitMediaReq)).toBeUndefined();
    auth.redirected(2);
    expect(auth.ownedHeaderToRemove(explicitMediaReq)).toBe(false);
  });

  it('refuses requests without fromMainFrameOf and isolates sessions per window', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://a.example', userId: '@a:hs', accessToken: 'tok-a' });
    auth.set(20, { baseUrl: 'https://b.example', userId: '@a:hs', accessToken: 'tok-b' });

    expect(
      auth.authorize(
        makeReq({
          id: 1,
          url: 'https://a.example/_matrix/client/v1/media/download/a.example/1',
          fromMainFrameOf: undefined,
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 2,
          url: 'https://b.example/_matrix/client/v1/media/download/b.example/1',
          fromMainFrameOf: 10,
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 3,
          url: 'https://b.example/_matrix/client/v1/media/download/b.example/1',
          fromMainFrameOf: 20,
        })
      )
    ).toBe('Bearer tok-b');
  });

  it('never answers a redirected id even when redirected to the same or another signed-in homeserver', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://a.example', userId: '@a:hs', accessToken: 'tok-a' });
    auth.set(20, { baseUrl: 'https://b.example', userId: '@a:hs', accessToken: 'tok-b' });

    expect(
      auth.authorize(
        makeReq({
          id: 7,
          url: 'https://a.example/_matrix/client/v1/media/download/a.example/1',
          fromMainFrameOf: 10,
        })
      )
    ).toBe('Bearer tok-a');
    auth.redirected(7);

    expect(
      auth.authorize(
        makeReq({
          id: 7,
          url: 'https://a.example/_matrix/client/v1/media/download/a.example/2',
          fromMainFrameOf: 10,
        })
      )
    ).toBeUndefined();
    expect(
      auth.authorize(
        makeReq({
          id: 7,
          url: 'https://b.example/_matrix/client/v1/media/download/b.example/2',
          fromMainFrameOf: 20,
        })
      )
    ).toBeUndefined();
  });

  it('removes only its own exact header on a redirected hop and forgets ids on done', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://a.example', userId: '@a:hs', accessToken: 'tok-a' });

    expect(
      auth.authorize(
        makeReq({
          id: 9,
          url: 'https://a.example/_matrix/client/v1/media/download/a.example/1',
        })
      )
    ).toBe('Bearer tok-a');
    auth.redirected(9);

    expect(
      auth.ownedHeaderToRemove(
        makeReq({
          id: 9,
          url: 'https://cdn.example/file',
          authorization: 'Bearer tok-a',
        })
      )
    ).toBe(true);
    expect(
      auth.ownedHeaderToRemove(
        makeReq({
          id: 9,
          url: 'https://cdn.example/file',
          authorization: 'Bearer different-caller-token',
        })
      )
    ).toBe(false);
    expect(
      auth.ownedHeaderToRemove(
        makeReq({
          id: 9,
          url: 'https://cdn.example/file',
          authorization: undefined,
        })
      )
    ).toBe(false);

    auth.done(9);
    expect(
      auth.ownedHeaderToRemove(
        makeReq({
          id: 9,
          url: 'https://cdn.example/file',
          authorization: 'Bearer tok-a',
        })
      )
    ).toBe(false);
    expect(
      auth.authorize(
        makeReq({
          id: 9,
          url: 'https://a.example/_matrix/client/v1/media/download/a.example/1',
        })
      )
    ).toBe('Bearer tok-a');
  });

  it('switches tokens on the same homeserver and clears on logout', () => {
    const auth = createMediaAuth();
    auth.set(10, { baseUrl: 'https://hs.example', userId: '@a:hs', accessToken: 'tok-1' });
    expect(auth.authorize(makeReq({ id: 1 }))).toBe('Bearer tok-1');

    auth.set(10, { baseUrl: 'https://hs.example', userId: '@a:hs', accessToken: 'tok-2' });
    expect(auth.authorize(makeReq({ id: 2 }))).toBe('Bearer tok-2');

    auth.set(10, undefined);
    expect(auth.authorize(makeReq({ id: 3 }))).toBeUndefined();
  });
});

describe('installMediaAuth', () => {
  afterEach(() => {
    ipcMainMock.on.mockReset();
  });

  const mainFrame = { url: `${APP_ORIGIN}/home`, origin: APP_ORIGIN };
  const owner = {
    id: 42,
    mainFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  const validEvent = { sender: owner, senderFrame: mainFrame };

  const pushChannel = () => {
    const call = ipcMainMock.on.mock.calls.findLast((c) => c[0] === 'desktop:set-media-session');
    expect(call).toBeDefined();
    const listener = call![1] as (event: object, ...args: unknown[]) => void;
    return (source: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => {
      const event = { ...source, returnValue: undefined as MediaSessionReply | undefined };
      listener(event, ...args);
      return event.returnValue;
    };
  };

  const cacheBypass = { 'Cache-Control': 'no-cache, no-store' };
  const ok = { result: { ok: true, value: undefined }, clearBlinkCache: false };
  const evict = { ...ok, clearBlinkCache: true };
  const badArguments = { result: { ok: false, code: 'BAD_ARGUMENTS' }, clearBlinkCache: false };
  const forbidden = { result: { ok: false, code: 'FORBIDDEN' }, clearBlinkCache: false };
  const alice = { baseUrl: 'https://hs.example', userId: '@alice:hs', accessToken: 'tok-a' };
  const bob = { baseUrl: `${alice.baseUrl}/`, userId: '@bob:hs', accessToken: 'tok-b' };
  const owner2 = { ...owner, id: 43 } as unknown as Electron.WebContents;
  const from2 = { sender: owner2, senderFrame: mainFrame };
  const aliceKey = JSON.stringify([alice.baseUrl, alice.userId]);
  const bobKey = JSON.stringify([alice.baseUrl, bob.userId]);
  const preview = {
    url: `${alice.baseUrl}/_matrix/client/v1/media/preview_url`,
    requestHeaders: { Authorization: 'Bearer tok-a' },
  };

  const withOwnerFile = async (test: (ownerPath: string) => Promise<void>): Promise<void> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-cache-'));
    try {
      await test(path.join(dir, 'media-cache-owner'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const deferredClear = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  const setup = (ownerPath?: string) => {
    const clearCache = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const hooks = {
      onBeforeSendHeaders:
        vi.fn<
          (
            filter: object,
            fn: (
              details: Electron.OnBeforeSendHeadersListenerDetails,
              cb: (res: Electron.BeforeSendResponse) => void
            ) => void
          ) => void
        >(),
      onBeforeRedirect: vi.fn<(filter: object, fn: (d: { id: number }) => void) => void>(),
      onCompleted: vi.fn<(filter: object, fn: (d: { id: number }) => void) => void>(),
      onErrorOccurred: vi.fn<(filter: object, fn: (d: { id: number }) => void) => void>(),
    };
    const owners = vi.fn(() => [owner, owner2]);
    const forget = installMediaAuth(
      { clearCache, webRequest: hooks } as unknown as Electron.Session,
      owners,
      { ownerPath }
    );
    const push = pushChannel();
    let nextId = 100;
    const send = (details: Partial<Electron.OnBeforeSendHeadersListenerDetails> = {}) => {
      const cb = vi.fn<(res: Electron.BeforeSendResponse) => void>();
      const request: Electron.OnBeforeSendHeadersListenerDetails = {
        id: nextId++,
        url: makeReq().url,
        method: 'GET',
        resourceType: 'image',
        requestHeaders: {},
        webContentsId: owner.id,
        referrer: '',
        timestamp: 0,
      };
      Object.defineProperties(request, Object.getOwnPropertyDescriptors(details));
      if (!('frame' in details)) request.frame = owner.mainFrame;
      hooks.onBeforeSendHeaders.mock.calls[0]![1](request, cb);
      expect(cb).toHaveBeenCalledOnce();
      if (details.id === undefined) hooks.onCompleted.mock.calls[0]![1]({ id: request.id });
      return cb.mock.calls[0]![0].requestHeaders;
    };
    return {
      clearCache,
      forget,
      owners,
      send,
      push,
      finish: (event: 'onCompleted' | 'onErrorOccurred', id: number) =>
        hooks[event].mock.calls[0]![1]({ id }),
      redirect: (id: number) => hooks.onBeforeRedirect.mock.calls[0]![1]({ id }),
    };
  };

  it('replies synchronously to switches, logout and malformed pushes, coalescing background clears', async () => {
    const { clearCache, push, send } = setup();
    const first = deferredClear();
    const trailing = deferredClear();
    clearCache.mockReturnValueOnce(first.promise).mockReturnValueOnce(trailing.promise);
    expect(push(validEvent, alice)).toEqual(ok);
    expect(
      push(validEvent, { ...alice, baseUrl: `${alice.baseUrl}/`, accessToken: 'refresh' })
    ).toEqual(ok);
    expect(send()).toEqual({ Authorization: 'Bearer refresh' });
    expect(clearCache).not.toHaveBeenCalled();

    expect(push(validEvent, bob)).toEqual(evict);
    expect(send()).toEqual({ Authorization: 'Bearer tok-b', ...cacheBypass });
    await Promise.resolve();
    expect(clearCache).toHaveBeenCalledOnce();
    expect(push({ sender: {}, senderFrame: mainFrame }, null)).toEqual(forbidden);
    expect(push(validEvent, null)).toEqual(evict);
    expect(send()).toEqual(cacheBypass);
    expect(push(validEvent, alice)).toEqual(evict);
    expect(push(validEvent, { ...alice, accessToken: '' })).toEqual({
      ...badArguments,
      clearBlinkCache: true,
    });
    expect(send()).toEqual(cacheBypass);
    expect(push(validEvent, bob)).toEqual(evict);
    await Promise.resolve();
    expect(clearCache).toHaveBeenCalledOnce();
    first.resolve();
    await Promise.resolve();
    expect(clearCache).toHaveBeenCalledTimes(2);
    expect(send()).toEqual({ Authorization: 'Bearer tok-b', ...cacheBypass });
    trailing.resolve();
    await Promise.resolve();
    expect(push(validEvent, bob)).toEqual(ok);
    expect(send()).toEqual({ Authorization: 'Bearer tok-b' });
  });

  it.each(['rejects', 'throws'])(
    'keeps bypass on when a clear %s until a retry succeeds',
    async (how) => {
      const { clearCache, push, send } = setup();
      clearCache.mockImplementationOnce(() => {
        if (how === 'throws') throw new Error('cache failure');
        return Promise.reject(new Error('cache failure'));
      });
      expect(push(validEvent, alice)).toEqual(ok);
      expect(push(validEvent, bob)).toEqual(evict);
      await Promise.resolve();
      await Promise.resolve();
      expect(send()).toEqual({ Authorization: 'Bearer tok-b', ...cacheBypass });
      expect(clearCache).toHaveBeenCalledOnce();
      expect(push(validEvent, bob)).toEqual(evict);
      await Promise.resolve();
      await Promise.resolve();
      expect(send()).toEqual({ Authorization: 'Bearer tok-b' });
      expect(clearCache).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['onCompleted', 'onErrorOccurred'] as const)(
    'runs a trailing clear after the last old request reaches %s',
    async (event) => {
      const { clearCache, push, send, finish } = setup();
      expect(push(validEvent, alice)).toEqual(ok);
      send({ id: 1 });
      send({ id: 2, ...preview });
      expect(push(validEvent, bob)).toEqual(evict);
      await Promise.resolve();
      await Promise.resolve();
      expect(send()).toEqual({ Authorization: 'Bearer tok-b', ...cacheBypass });
      finish(event, 1);
      await Promise.resolve();
      expect(clearCache).toHaveBeenCalledOnce();
      finish(event, 2);
      await Promise.resolve();
      expect(clearCache).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      expect(send()).toEqual({ Authorization: 'Bearer tok-b' });
    }
  );

  it('bypasses anonymous media including HEAD and redirected hops, merging cache directives case-insensitively', () => {
    const { push, redirect, send } = setup();
    expect(push(validEvent, alice)).toEqual(ok);
    expect(send({ webContentsId: owner2.id })).toEqual(cacheBypass);
    expect(send({ resourceType: 'subFrame' })).toEqual(cacheBypass);
    expect(
      send({
        method: 'HEAD',
        requestHeaders: { 'cache-CONTROL': 'max-age=60, NO-CACHE, No-Store' },
      })
    ).toEqual({
      'cache-CONTROL': 'max-age=60, NO-CACHE, No-Store',
    });
    expect(send({ method: 'POST' })).toBeUndefined();
    expect(send({ requestHeaders: { authorization: 'Bearer explicit' } })).toBeUndefined();
    send({ id: 1 });
    redirect(1);
    expect(
      send({
        id: 1,
        requestHeaders: { authorization: 'Bearer tok-a', 'cache-control': 'NO-STORE' },
      })
    ).toEqual({
      'cache-control': 'NO-STORE, no-cache',
    });
  });

  it.each([
    { next: bob, persisted: bobKey },
    { next: null, persisted: 'null' },
  ])(
    'reuses its owner across window destruction and clears for a different startup session: $persisted',
    async ({ next, persisted }) => {
      await withOwnerFile(async (ownerPath) => {
        fs.writeFileSync(ownerPath, 'null');
        const first = setup(ownerPath);
        expect(first.push(validEvent, alice)).toEqual(ok);
        expect(first.push(from2, { ...alice, baseUrl: bob.baseUrl })).toEqual(ok);
        expect(first.send()).toEqual({ Authorization: 'Bearer tok-a' });
        first.forget(owner.id);
        first.forget(owner2.id);
        expect(first.send()).toEqual(cacheBypass);
        await Promise.resolve();
        expect(first.clearCache).not.toHaveBeenCalled();
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe(aliceKey);

        const resumed = setup(ownerPath);
        expect(resumed.send(preview)).toEqual({ ...preview.requestHeaders, ...cacheBypass });
        expect(resumed.push(validEvent, alice)).toEqual(ok);
        expect(resumed.send(preview)).toBeUndefined();
        await Promise.resolve();
        expect(resumed.clearCache).not.toHaveBeenCalled();

        const changed = setup(ownerPath);
        expect(changed.push(validEvent, next)).toEqual(evict);
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe('dirty');
        expect(changed.send(preview)).toEqual({ ...preview.requestHeaders, ...cacheBypass });
        await Promise.resolve();
        await Promise.resolve();
        expect(changed.clearCache).toHaveBeenCalledOnce();
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe(persisted);

        const restart = setup(ownerPath);
        expect(restart.push(validEvent, next)).toEqual(ok);
        await Promise.resolve();
        expect(restart.clearCache).not.toHaveBeenCalled();
      });
    }
  );

  it.each([undefined, 'dirty', '["truncated'])(
    'starts a clear for a missing, dirty or malformed owner file (%s) and bypasses all reads',
    async (value) => {
      await withOwnerFile(async (ownerPath) => {
        if (value !== undefined) fs.writeFileSync(ownerPath, value);
        const { clearCache, push, send } = setup(ownerPath);
        const clear = deferredClear();
        clearCache.mockReturnValueOnce(clear.promise);
        expect(send(preview)).toEqual({ ...preview.requestHeaders, ...cacheBypass });
        expect(send({ method: 'HEAD', url: 'https://other.example/public' })).toEqual(cacheBypass);
        expect(send({ ...preview, method: 'POST' })).toBeUndefined();
        await Promise.resolve();
        expect(clearCache).toHaveBeenCalledOnce();
        expect(push(validEvent, alice)).toEqual(evict);
        clear.resolve();
        await Promise.resolve();
        expect(clearCache).toHaveBeenCalledOnce();
        expect(push(validEvent, alice)).toEqual(ok);
        expect(send(preview)).toBeUndefined();
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe(aliceKey);
      });
    }
  );

  it.each([false, true])(
    'keeps conflicting owners dirty until a trailing clear (both windows gone: %s)',
    async (bothGone) => {
      await withOwnerFile(async (ownerPath) => {
        fs.writeFileSync(ownerPath, 'null');
        const { clearCache, forget, push, send } = setup(ownerPath);
        const trailing = deferredClear();
        clearCache.mockResolvedValueOnce(undefined).mockReturnValueOnce(trailing.promise);
        expect(push(validEvent, alice)).toEqual(ok);
        expect(push(from2, bob)).toEqual(evict);
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe('dirty');
        await Promise.resolve();
        await Promise.resolve();
        expect(clearCache).toHaveBeenCalledOnce();
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe('dirty');
        expect(send()).toEqual({ Authorization: 'Bearer tok-a', ...cacheBypass });
        expect(send({ webContentsId: owner2.id })).toEqual({
          Authorization: 'Bearer tok-b',
          ...cacheBypass,
        });

        forget(owner2.id);
        if (bothGone) forget(owner.id);
        await Promise.resolve();
        expect(clearCache).toHaveBeenCalledTimes(2);
        expect(fs.readFileSync(ownerPath, 'utf8')).toBe('dirty');
        expect(send({ webContentsId: owner2.id })).toEqual(cacheBypass);
        trailing.resolve();
        await Promise.resolve();
        if (bothGone) expect(fs.readFileSync(ownerPath, 'utf8')).toBe('null');
        else {
          expect(fs.readFileSync(ownerPath, 'utf8')).toBe(aliceKey);
          expect(send()).toEqual({ Authorization: 'Bearer tok-a' });
        }
      });
    }
  );

  it('caches public reads from the owning window without sharing private media', async () => {
    const { push, send } = setup();
    expect(push(validEvent, alice)).toEqual(ok);
    expect(push(from2, bob)).toEqual(evict);
    expect(push(from2, null)).toEqual(evict);
    await Promise.resolve();
    await Promise.resolve();
    expect(send({ url: 'https://a.example/.well-known/matrix/client' })).toBeUndefined();
    expect(send({ resourceType: 'subFrame' })).toEqual(cacheBypass);
    expect(send(preview)).toBeUndefined();
    expect(send({ url: preview.url, webContentsId: owner2.id })).toEqual(cacheBypass);
    expect(send({ ...preview, webContentsId: owner2.id })).toEqual({
      ...preview.requestHeaders,
      ...cacheBypass,
    });
  });

  it('keeps bypass on when it cannot persist the first owner', async () => {
    await withOwnerFile(async (ownerPath) => {
      fs.writeFileSync(ownerPath, 'null');
      const { clearCache, push, send } = setup(ownerPath);
      fs.unlinkSync(ownerPath);
      fs.mkdirSync(ownerPath); // The path was readable at startup but is no longer writable.
      expect(push(validEvent, alice)).toEqual(evict);
      await Promise.resolve();
      await Promise.resolve();
      expect(clearCache).toHaveBeenCalledOnce();
      expect(send()).toEqual({ Authorization: 'Bearer tok-a', ...cacheBypass });
      expect(send(preview)).toEqual({ ...preview.requestHeaders, ...cacheBypass });
    });
  });

  it('rejects invalid sessions and unauthorized IPC, without stripping caller-owned headers', () => {
    const { owners, push, send, redirect, finish } = setup();
    for (const invalid of [
      { ...alice, baseUrl: 'http://remote.example' },
      { ...alice, baseUrl: 'https://user:pass@hs.example' },
      { ...alice, accessToken: '' },
      { ...alice, accessToken: '   ' },
      { ...alice, accessToken: 'a\r\nb' },
      { baseUrl: alice.baseUrl, accessToken: alice.accessToken },
      'bad',
    ]) {
      expect(push(validEvent, invalid)).toEqual(badArguments);
    }
    expect(push(validEvent, null, 'extra')).toEqual(badArguments);

    const baseUrl = 'http://127.0.0.1:8008';
    const url = `${baseUrl}/_matrix/client/v1/media/download/hs/abc`;
    expect(push(validEvent, { ...alice, baseUrl })).toEqual(ok);
    expect(push({ sender: {}, senderFrame: mainFrame }, null)).toEqual(forbidden);
    owners.mockImplementationOnce(() => {
      throw new Error('window lookup failed');
    });
    expect(push(validEvent, null)).toEqual(forbidden);
    expect(send({ id: 1, url })).toEqual({ Authorization: 'Bearer tok-a' });
    redirect(1);

    const disposedFrame = {
      get frame(): Electron.WebFrameMain {
        throw new Error('frame disposed');
      },
    };
    expect(
      send(Object.defineProperties({ url }, Object.getOwnPropertyDescriptors(disposedFrame)))
    ).toEqual(cacheBypass);
    const redirectHop = Object.defineProperties(
      { id: 1, url: 'https://other.example/file' },
      Object.getOwnPropertyDescriptors(disposedFrame)
    );
    expect(
      send(
        Object.assign(redirectHop, {
          requestHeaders: { authorization: 'Bearer tok-a', Accept: 'image/*' },
        })
      )
    ).toEqual({ Accept: 'image/*' });
    expect(
      send(Object.assign(redirectHop, { requestHeaders: { Authorization: 'Bearer caller-tok' } }))
    ).toBeUndefined();
    finish('onCompleted', 1);
  });

  it('always answers the request when reading its headers throws', () => {
    const { send } = setup();
    expect(
      send({
        get requestHeaders(): never {
          throw new Error('headers unavailable');
        },
      })
    ).toBeUndefined();
  });
});
