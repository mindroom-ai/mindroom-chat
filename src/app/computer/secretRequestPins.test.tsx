// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../threads/open/test-utils/deferred';
import {
  ClientConfigProvider,
  type ClientConfig,
  type ClientConfigAuthority,
} from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { clientMindroomTransports, disposeMindroomTransports } from './mindroomTransportLifecycle';
import { readSecretRequestPins, SecretRequestPinsFeature } from './secretRequestPins';

const VIEWER = '@viewer:example.org';
const ONE = 'https://one.example.org';
const TWO = 'https://two.example.org';
const PIN = {
  user_id: '@mindroom_helper:example.org',
  device_id: 'EXAMPLE',
  ed25519: 'A'.repeat(43),
  curve25519: `${'B'.repeat(42)}A`,
};
const NEXT = { ...PIN, device_id: 'NEXT' };
const pins = (devices = [PIN]) => Response.json({ v: 1, devices });
const clients: ReturnType<typeof createClient>[] = [];
const online = () => window.dispatchEvent(new Event('online'));
const choice = getComputerServicePreferenceAtom(VIEWER);

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  clients.splice(0).forEach(disposeMindroomTransports);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const setup = (computers: NonNullable<ClientConfig['mindroom']>['computers'] = { apiUrl: ONE }) => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: VIEWER,
    accessToken: 'fixture',
  });
  clients.push(mx);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({
    access_token: 'fixture',
    expires_in: 3600,
    matrix_server_name: 'example.org',
  });
  const read = vi.fn<(origin: string) => Promise<Response>>(async () => pins());
  const exchange = vi.fn(async () =>
    Response.json({ session_token: 'fixture', expires_at: Date.now() / 1000 + 3600 })
  );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/versions'))
      return Response.json({
        versions: ['v1.11'],
        unstable_features: { 'io.mindroom.openid_audience': true },
      });
    if (url.pathname === '/api/client-sessions') return exchange();
    expect(url.pathname).toBe('/api/client-sessions/matrix-devices');
    return read(url.origin);
  });
  const view = (authority?: ClientConfigAuthority) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{ mindroom: { computers } }} authority={authority}>
        <SecretRequestPinsFeature />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
  return { mx, mount: () => render(view()), view, read, exchange };
};
const expectPins = (origin: string, expected = [PIN]) =>
  expect(readSecretRequestPins(VIEWER, origin)).toEqual(expected);

it('replaces the whole set on restored reachability, isolating viewers and origins', async () => {
  const t = setup({ apiUrl: ONE, trustedApiUrls: [TWO, 'http://localhost:8000'] });
  t.read.mockImplementation(async (origin) => pins(origin === ONE ? [PIN, NEXT] : [NEXT]));
  t.mount();
  await waitFor(() => expectPins(ONE, [PIN, NEXT]));
  await waitFor(() => expectPins(TWO, [NEXT]));
  expect(t.read.mock.calls.map(([origin]) => origin).sort()).toEqual([ONE, TWO]);
  expect(readSecretRequestPins('@other:example.org', ONE)).toEqual([]);
  expectPins('https://unchosen.example.org', []);
  t.read.mockImplementation(async (origin) => pins(origin === ONE ? [NEXT] : []));
  online();
  await waitFor(() => {
    expectPins(ONE, [NEXT]);
    expectPins(TWO, []);
  });
});

it.each([
  ['old route', () => new Response(null, { status: 404 })],
  ['forbidden', () => new Response(null, { status: 403 })],
  ['unauthorized', () => new Response(null, { status: 401 })],
  ['invalid JSON', () => new Response('not json')],
  ['invalid key', () => pins([{ ...PIN, ed25519: `${PIN.ed25519}=` }])],
])('clears a previous good set on %s', async (_case, refusal) => {
  const t = setup();
  t.mount();
  await waitFor(() => expectPins(ONE));
  t.read.mockImplementation(async () => refusal());
  online();
  await waitFor(() => expectPins(ONE, []));
});

it('keeps fresh pins after a transient HTTP failure without extending their expiration', async () => {
  const t = setup();
  t.mount();
  await waitFor(() => expectPins(ONE));
  const previous = JSON.stringify(localStorage);
  t.read.mockResolvedValue(new Response(null, { status: 503 }));
  await act(async () => {
    online();
  });
  expect(t.read).toHaveBeenCalledTimes(2);
  expectPins(ONE);
  expect(JSON.stringify(localStorage)).toBe(previous);
});

it.each(['choice', 'unmount', 'dispose', 'deactivate'] as const)(
  'ignores an in-flight refresh after %s',
  async (reason) => {
    const t = setup({});
    getDefaultStore().set(choice, ONE);
    let finish!: (response: Response) => void;
    t.read.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
    );
    const shell = t.mount();
    await waitFor(() => expect(t.read).toHaveBeenCalledWith(ONE));
    if (reason === 'choice') {
      act(() => {
        getDefaultStore().set(choice, TWO);
      });
      await waitFor(() => expectPins(TWO));
    } else if (reason === 'unmount') shell.unmount();
    else if (reason === 'dispose') disposeMindroomTransports(t.mx);
    else markClientDeactivated(t.mx);
    await act(async () => {
      finish(pins());
    });
    expectPins(ONE, []);
  }
);

it.each([null, '', TWO])('revokes personal pins when changing the choice to %j', async (next) => {
  const t = setup({});
  getDefaultStore().set(choice, ONE);
  const shell = t.mount();
  await waitFor(() => expectPins(ONE));
  shell.unmount();
  // The Settings owner must revoke pins even if the warmer isn't mounted.
  getDefaultStore().set(choice, next);
  getDefaultStore().set(choice, ONE);
  t.read.mockRejectedValue(new TypeError('Offline'));
  t.mount();
  await waitFor(() => expect(t.read).toHaveBeenCalledTimes(2));
  expectPins(ONE, []);
});

it('keeps pins for a removed preference that is independently trusted by the deployment', async () => {
  const t = setup({ trustedApiUrls: [ONE] });
  getDefaultStore().set(choice, ONE);
  t.mount();
  await waitFor(() => expectPins(ONE));
  t.read.mockRejectedValue(new TypeError('Offline'));
  await act(async () => {
    getDefaultStore().set(choice, null);
  });
  expectPins(ONE);
});

it('never accepts an old in-flight pin read after changing the choice away and back', async () => {
  const t = setup({});
  getDefaultStore().set(choice, ONE);
  let finish!: (response: Response) => void;
  t.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  t.read.mockRejectedValue(new TypeError('Offline'));
  t.mount();
  await waitFor(() => expect(t.read).toHaveBeenCalledWith(ONE));
  await act(async () => {
    getDefaultStore().set(choice, TWO);
    getDefaultStore().set(choice, ONE);
    finish(pins());
  });
  expectPins(ONE, []);
});

it('prunes a pin when fresh config removes the origin but the router still displays it', async () => {
  const t = setup({ apiUrl: ONE });
  const shell = render(t.view('pending'));
  shell.rerender(t.view({ mindroom: { computers: { apiUrl: ONE } } }));
  await waitFor(() => expectPins(ONE));
  const reads = t.read.mock.calls.length;
  shell.rerender(t.view({ hashRouter: { enabled: true } }));
  expectPins(ONE, []);
  await act(async () => online());
  expect(t.read).toHaveBeenCalledTimes(reads);
});

it('renews a stale client session before deciding whether to revoke pins', async () => {
  const t = setup();
  t.mount();
  await waitFor(() => expectPins(ONE));
  t.read.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValue(pins([NEXT]));
  online();
  await waitFor(() => expectPins(ONE, [NEXT]));
  expect(t.exchange).toHaveBeenCalledTimes(2);
  expect(t.read).toHaveBeenCalledTimes(3);
});

it.each([401, 403])('revokes pins on a sign-in %i even if its body stalls', async (status) => {
  const t = setup();
  t.mount();
  await waitFor(() => expectPins(ONE));
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 3600_000);
  const refusal = new Response(null, { status });
  const body = deferred<unknown>();
  const readBody = vi.spyOn(refusal, 'json').mockReturnValue(body.promise);
  t.exchange.mockResolvedValueOnce(refusal);
  await act(async () => {
    online();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(readBody).toHaveBeenCalledOnce();
  expectPins(ONE);
  await act(() => vi.advanceTimersByTimeAsync(8_000));
  expectPins(ONE, []);
  await act(async () => body.resolve({}));
});

it.each(['online', 'origin recovery'])(
  'warms on %s despite a stalled earlier read',
  async (event) => {
    const t = setup();
    const oldRead = deferred<Response>();
    t.read.mockReturnValueOnce(oldRead.promise).mockResolvedValue(pins([NEXT]));
    t.mount();
    await waitFor(() => expect(t.read).toHaveBeenCalledOnce());
    if (event === 'online') online();
    else clientMindroomTransports(t.mx).recovered(ONE);
    await waitFor(() => expectPins(ONE, [NEXT]));
    await act(async () => oldRead.resolve(pins()));
    expectPins(ONE, [NEXT]);
    expect(t.read).toHaveBeenCalledTimes(2);
  }
);
