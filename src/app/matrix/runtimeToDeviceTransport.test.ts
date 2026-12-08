import { ConnectionError, createClient, Method } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { sendEncryptedToDeviceOnce } from './runtimeToDeviceTransport';

const message = {
  userId: '@mindroom_code:example.org',
  deviceId: 'DEV1234567',
  payload: { ciphertext: 'opaque' },
};
const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', accessToken: 'matrix-token' });
  const fetch = vi.spyOn(mx.http, 'fetch').mockResolvedValue(Response.json({}));
  const controller = new AbortController();
  const send = () => sendEncryptedToDeviceOnce(mx, message, 'txn/with space', controller.signal);
  return { fetch, send, controller };
};

it('makes one authenticated, non-redirecting PUT with the caller signal', async () => {
  const { fetch, send, controller } = setup();
  await expect(send()).resolves.toEqual({});
  const url =
    'https://example.org/_matrix/client/v3/sendToDevice/m.room.encrypted/txn%2Fwith%20space';
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(url), {
    redirect: 'error',
    method: Method.Put,
    signal: controller.signal,
    mode: 'cors',
    referrer: '',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    credentials: 'omit',
    headers: {
      Authorization: 'Bearer matrix-token',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      messages: { [message.userId]: { [message.deviceId]: message.payload } },
    }),
  });
  expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
});

it('does not start the PUT after cancellation', () => {
  const { fetch, send, controller } = setup();
  const reason = new DOMException('caller aborted', 'AbortError');
  controller.abort(reason);
  expect(send).toThrow(reason);
  expect(fetch).not.toHaveBeenCalled();
});

it('propagates a fetch AbortError without wrapping it', async () => {
  const { fetch, send } = setup();
  const error = new DOMException('fetch aborted', 'AbortError');
  fetch.mockRejectedValueOnce(error);
  await expect(send()).rejects.toBe(error);
});

it('wraps a network or redirect failure in ConnectionError', async () => {
  const { fetch, send } = setup();
  fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(send()).rejects.toBeInstanceOf(ConnectionError);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [200, 'json'],
  [429, 'text'],
] as const)('cancels a stalled %i response body read', async (status, readBody) => {
  const { fetch, send, controller } = setup();
  const response = Response.json({}, { status });
  const reading = vi
    .spyOn(response, readBody)
    .mockImplementation(() => new Promise(() => undefined));
  fetch.mockResolvedValueOnce(response);
  const result = expect(send()).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(1));
  controller.abort();
  await result;
});
