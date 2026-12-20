import {
  DeviceId,
  initAsync,
  KeysUploadRequest,
  OlmMachine,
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

const setup = async () => {
  const queries = vi.fn<typeof fetch>(async () => Response.json(listed));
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
        return Response.json({ device_keys: {}, failures: {} });
      }
      if (pathname.endsWith('/keys/upload')) return Response.json({ one_time_key_counts: {} });
      return Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 });
    },
  });
  await client.initRustCrypto({ useIndexedDB: false });
  const crypto = defined(client.getCrypto(), 'Rust crypto') as RustCrypto;
  const cached = async () =>
    (await crypto.getUserDeviceInfo([AGENT])).get(AGENT)?.get(DEVICE)?.getIdentityKey();
  await crypto.getUserDeviceInfo([AGENT], true);
  expect(await cached()).toBe(curveKey);
  queries.mockClear();
  const refresh = (signal = new AbortController().signal) =>
    crypto.refreshDeviceIdentityKey(AGENT, DEVICE, signal);
  return { cached, crypto, queries, refresh };
};

it('applies the target query through Rust after an older queued query', async () => {
  const { cached, crypto, queries, refresh } = await setup();
  let completeOlder!: (response: Response) => void;
  queries.mockReturnValueOnce(
    new Promise((resolve) => {
      completeOlder = resolve;
    })
  );
  await crypto.processSyncChanges({
    toDeviceEvents: [],
    deviceLists: { changed: [AGENT], left: [] },
    oneTimeKeysCounts: {},
  });
  crypto.onSyncCompleted({});
  await vi.waitFor(() => expect(queries).toHaveBeenCalledOnce());
  queries.mockResolvedValueOnce(Response.json(empty));
  const refreshed = refresh();
  // While the old request is still in flight, the explicit query must not overtake it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(queries).toHaveBeenCalledOnce();
  completeOlder(Response.json(listed));
  await expect(refreshed).resolves.toBeUndefined();
  expect(queries).toHaveBeenCalledTimes(2);
  const [, init] = defined(queries.mock.lastCall, 'fresh key query');
  expect(JSON.parse(String(init?.body)).device_keys).toEqual({ [AGENT]: [] });
  expect(await cached()).toBeUndefined();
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
