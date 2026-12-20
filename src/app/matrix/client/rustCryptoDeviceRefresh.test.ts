import {
  DeviceId,
  initAsync,
  KeysUploadRequest,
  OlmMachine,
  RequestType,
  UserId,
} from '@matrix-org/matrix-sdk-crypto-wasm';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import type { RustCrypto } from 'matrix-js-sdk/lib/rust-crypto/rust-crypto';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { defined } from '../../../test/utils/defined';

const USER = '@viewer:example.org';
const AGENT = '@agent:example.net';
const DEVICE = 'AGENT';
const empty = { device_keys: { [AGENT]: {} }, failures: {} };
let client: MatrixClient | undefined;
let listed: object;
let curveKey: string;

beforeAll(async () => {
  await initAsync();
  const peer = await OlmMachine.initialize(new UserId(AGENT), new DeviceId(DEVICE));
  try {
    const upload = defined(
      (await peer.outgoingRequests()).find((request) => request instanceof KeysUploadRequest),
      'device key upload'
    );
    const { device_keys: device } = JSON.parse(upload.body);
    listed = { device_keys: { [AGENT]: { [DEVICE]: device } }, failures: {} };
    curveKey = device.keys[`curve25519:${DEVICE}`];
  } finally {
    peer.free();
  }
});

afterEach(() => client?.stopClient());

const setup = async (trackOwn = false) => {
  const queries = vi.fn<typeof fetch>(async () => Response.json(listed));
  const ownQueries = vi.fn<typeof fetch>(async () =>
    Response.json({ device_keys: { [USER]: {} }, failures: {} })
  );
  client = createClient({
    baseUrl: 'https://example.org',
    userId: USER,
    deviceId: 'VIEWER',
    accessToken: 'token',
    fetchFn: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/keys/query')) {
        const { device_keys: targets } = JSON.parse(String(init?.body));
        if (Object.hasOwn(targets, AGENT)) return queries(input, init);
        return ownQueries(input, init);
      }
      if (pathname.endsWith('/keys/upload')) return Response.json({ one_time_key_counts: {} });
      return Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 });
    },
  });
  await client.initRustCrypto({ useIndexedDB: false });
  const crypto = defined(client.getCrypto(), 'Rust crypto') as RustCrypto;
  const cached = async () =>
    (await crypto.getUserDeviceInfo([AGENT])).get(AGENT)?.get(DEVICE)?.getIdentityKey();
  await crypto.getUserDeviceInfo(trackOwn ? [USER, AGENT] : [AGENT], true);
  expect(await cached()).toBe(curveKey);
  queries.mockClear();
  ownQueries.mockClear();
  const refresh = (signal = new AbortController().signal) =>
    crypto.refreshDeviceIdentityKey(AGENT, DEVICE, signal);
  return { cached, crypto, queries, ownQueries, refresh };
};

const hold = <T>() => {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const queueAgentQuery = async (crypto: RustCrypto) => {
  await crypto.processSyncChanges({
    toDeviceEvents: [],
    deviceLists: { changed: [AGENT], left: [] },
    oneTimeKeysCounts: {},
  });
  crypto.onSyncCompleted({});
};

it('does not hold recovery for the local account behind an unrelated federated query', async () => {
  const { crypto, queries, ownQueries } = await setup(true);
  const older = hold<Response>();
  queries.mockReturnValueOnce(older.promise);
  await queueAgentQuery(crypto);
  await vi.waitFor(() => expect(queries).toHaveBeenCalledOnce());
  // This is the ordinary SDK query used by account recovery, not a camera refresh.
  const recovery = crypto.userHasCrossSigningKeys(USER, true);
  try {
    await vi.waitFor(() => expect(ownQueries).toHaveBeenCalledOnce());
    await expect(recovery).resolves.toBe(false);
  } finally {
    older.release(Response.json(listed));
    await recovery;
  }
});

it.each(['ordinary', 'superseded explicit'])(
  'applies the fresh query after an overlapping %s response is applied in Rust',
  async (kind) => {
    const { cached, crypto, queries, refresh } = await setup();
    const { olmMachine } = crypto as unknown as { olmMachine: OlmMachine };
    const mark = olmMachine.markRequestAsSent.bind(olmMachine);
    const applying = vi.fn();
    const apply = hold<void>();
    const spy = vi
      .spyOn(olmMachine, 'markRequestAsSent')
      .mockImplementation(async (id, type, raw) => {
        if (type === RequestType.KeysQuery && JSON.parse(raw).device_keys?.[AGENT]?.[DEVICE]) {
          applying();
          await apply.promise;
        }
        return mark(id, type, raw);
      });
    const owner = new AbortController();
    const older =
      kind === 'ordinary'
        ? queueAgentQuery(crypto)
        : refresh(owner.signal).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(applying).toHaveBeenCalledOnce());
      owner.abort();
      queries.mockResolvedValueOnce(Response.json(empty));
      const refreshed = refresh();
      // Receiving the HTTP response is not enough, even if the previous owner has aborted.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(queries).toHaveBeenCalledOnce();
      apply.release();
      await expect(refreshed).resolves.toBeUndefined();
      if (kind !== 'ordinary') expect(await older).toMatchObject({ name: 'AbortError' });
      expect(queries).toHaveBeenCalledTimes(2);
      const [, init] = defined(queries.mock.lastCall, 'fresh key query');
      expect(JSON.parse(String(init?.body)).device_keys).toEqual({ [AGENT]: [] });
      expect(await cached()).toBeUndefined();
    } finally {
      apply.release();
      await older;
      spy.mockRestore();
    }
  }
);

it('checks again for a stock query started while the refresh waits', async () => {
  const { crypto, ownQueries } = await setup(true);
  const first = hold<Response>();
  const second = hold<Response>();
  ownQueries.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const ownKeys = () => Response.json({ device_keys: { [USER]: {} }, failures: {} });
  const earlier = crypto.userHasCrossSigningKeys(USER, true);
  await vi.waitFor(() => expect(ownQueries).toHaveBeenCalledOnce());
  const refreshed = crypto.refreshDeviceIdentityKey(USER, 'VIEWER', new AbortController().signal);
  const later = crypto.userHasCrossSigningKeys(USER, true);
  try {
    // The second stock request does not wait for either the first or the refresh.
    await vi.waitFor(() => expect(ownQueries).toHaveBeenCalledTimes(2));
    first.release(ownKeys());
    await earlier;
    expect(ownQueries).toHaveBeenCalledTimes(2);
    second.release(ownKeys());
    await later;
    await expect(refreshed).resolves.toBeUndefined();
    expect(ownQueries).toHaveBeenCalledTimes(3);
  } finally {
    first.release(ownKeys());
    second.release(ownKeys());
    await Promise.all([earlier, later, refreshed]);
  }
});

it('aborts a refresh waiting on an ordinary query without cancelling or dispatching', async () => {
  const { cached, crypto, queries, refresh } = await setup();
  const older = hold<Response>();
  queries.mockReturnValueOnce(older.promise);
  await queueAgentQuery(crypto);
  await vi.waitFor(() => expect(queries).toHaveBeenCalledOnce());
  const [, init] = defined(queries.mock.lastCall, 'ordinary query');
  const owner = new AbortController();
  const aborted = vi.fn();
  const refreshing = refresh(owner.signal).catch(aborted);
  try {
    // Give the refresh a chance to start waiting, then abort while the older poll is still held.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queries).toHaveBeenCalledOnce();
    owner.abort();
    await vi.waitFor(() =>
      expect(aborted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'AbortError' })
      )
    );
    expect(init?.signal?.aborted).toBe(false);
  } finally {
    older.release(Response.json(listed));
    await refreshing;
  }
  expect(await cached()).toBe(curveKey);
  expect(queries).toHaveBeenCalledOnce();
});

it.each(['HTTP error', 'partial response'])(
  'does not return cached device keys on %s',
  async (failure) => {
    const { cached, queries, refresh } = await setup();
    queries.mockResolvedValueOnce(
      failure === 'HTTP error'
        ? Response.json({ errcode: 'M_UNKNOWN' }, { status: 503 })
        : Response.json({ ...empty, failures: { 'example.net': { errcode: 'M_UNAVAILABLE' } } })
    );
    const result = expect(refresh()).rejects;
    if (failure === 'HTTP error') await result.toMatchObject({ httpStatus: 503 });
    else await result.toThrow('Incomplete device key query');
    expect(queries).toHaveBeenCalledOnce();
    expect(await cached()).toBe(curveKey);
    await expect(refresh()).resolves.toBe(curveKey);
  }
);
