// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConnectionError, MatrixError } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../threads/open/test-utils/deferred';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { secretAnswerStorageKey } from '../preferences/accountStorageKeys';
import { clientSessions } from '../computer/clientSessions';
import { isSecretAnswerUnconfirmed } from '../computer/sendSecretRequestAnswer';
import { readSecretRequestPins } from '../computer/secretRequestPins';
import {
  VIEWER,
  ORIGIN,
  ELSEWHERE,
  ROOM,
  PATH,
  SAMPLE,
  pin,
  setup,
  network,
  keyRequest,
  temporaryRequest,
  view,
  warmed,
  answerCard,
  disposeFixtures,
} from './secretRequest.testFixtures';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  disposeFixtures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('rewarms pins after a confirmed direct answer recovers from startup failure', async () => {
  const net = network();
  const t = setup();
  net.exchange.mockRejectedValueOnce(new TypeError('Offline'));
  render(view(t, keyRequest()));
  await waitFor(() => expect(net.exchange).toHaveBeenCalledOnce());
  expect(readSecretRequestPins(VIEWER, ORIGIN)).toEqual([]);

  const reply = deferred<Response>();
  net.readPins.mockReturnValueOnce(reply.promise);
  await answerCard('Decline');
  await screen.findByText('Declined, waiting for the agent');
  expect(net.readPins).toHaveBeenCalledOnce();
  expect(net.exchange).toHaveBeenCalledTimes(2);
  reply.resolve(Response.json({ v: 1, devices: [pin] }));
  await warmed();
});

it('does not recreate an answer marker removed by sign-out during a POST', async () => {
  const net = network();
  const t = setup();
  const card = render(view(t, keyRequest()));
  await warmed();
  const response = deferred<Response>();
  net.post.mockReturnValueOnce(response.promise);
  await answerCard('Save');
  await waitFor(() => expect(net.post).toHaveBeenCalledOnce());
  const key = secretAnswerStorageKey(VIEWER, PATH);
  expect(localStorage.getItem(key)).not.toBeNull();

  card.unmount();
  await act(async () => {
    markClientDeactivated(t.mx);
    localStorage.removeItem(key);
    response.resolve(new Response(null, { status: 204 }));
  });
  expect(localStorage.getItem(key)).toBeNull();
});

it.each([403, 404, 422])(
  'unlocks after the POST deadline when a %i diagnostic stalls',
  async (status) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    const card = render(view(t, request));
    await warmed();
    const decline = () => screen.getByRole('button', { name: 'Decline' });
    await waitFor(() => expect(decline()).toHaveProperty('disabled', false));
    const headers = deferred<Response>();
    net.post.mockReturnValueOnce(headers.promise);
    vi.useFakeTimers();
    fireEvent.click(decline());
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(net.post).toHaveBeenCalledOnce();
    const response = new Response(null, { status });
    const read = vi.spyOn(response, 'json').mockReturnValue(new Promise(() => undefined));
    await act(async () => headers.resolve(response));
    expect(read).toHaveBeenCalledOnce();
    if (status === 404) {
      card.rerender(view(t));
      card.rerender(view(t, request));
    }

    await act(() => vi.advanceTimersByTimeAsync(9_999));
    expect(decline().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(decline());
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(decline().hasAttribute('aria-disabled')).toBe(false);
    expect(net.post).toHaveBeenCalledOnce();
    expect(t.put).not.toHaveBeenCalled();
    expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
    if (status !== 404)
      expect(screen.getByRole('alert').textContent).toBe(
        "The server couldn't complete this request."
      );
    vi.useRealTimers();
    fireEvent.click(decline());
    await screen.findByText('Declined, waiting for the agent');
    expect(net.post).toHaveBeenCalledTimes(2);
  }
);

it.each([500, 502, 503, 504, 524, 'timeout'])(
  'does not retry an attempted direct POST after %s',
  async (result) => {
    const net = network();
    const t = setup();
    render(view(t, keyRequest()));
    await warmed();
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.input(screen.getByRole('textbox'), { target: { value: SAMPLE } });
    await waitFor(() => expect(save).toHaveProperty('disabled', false));
    if (typeof result === 'number')
      net.post.mockResolvedValue(new Response(null, { status: result }));
    else {
      net.post.mockImplementation(() => new Promise(() => undefined));
      vi.useFakeTimers();
    }
    fireEvent.click(save);
    if (result === 'timeout') {
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(net.post).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      vi.useRealTimers();
    }
    expect((await screen.findByRole('alert')).textContent).toContain('Wait for the agent');
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
    fireEvent.click(save);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(net.post).toHaveBeenCalledTimes(1);
    expect(t.put).not.toHaveBeenCalled();
  }
);

it('does not resend an unauthorized direct POST, but allows a manual retry', async () => {
  const net = network();
  const t = setup();
  render(view(t, temporaryRequest()));
  await warmed();
  net.post.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await answerCard('Send');
  expect((await screen.findByRole('alert')).textContent).toBe(
    "The server couldn't complete this request."
  );
  expect(net.post).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('textbox')).toHaveProperty('value', SAMPLE);
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText('Sent, waiting for the agent');
  expect(net.post).toHaveBeenCalledTimes(2);
  expect(t.put).not.toHaveBeenCalled();
});

it.each(['visible redirect', 'opaque redirect', 401, 403, 511] as const)(
  'stops on health probe %s',
  async (kind) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    render(view(t, request));
    await warmed();
    const response =
      typeof kind === 'number'
        ? new Response(null, { status: kind })
        : Response.redirect(ELSEWHERE);
    if (kind === 'opaque redirect')
      Object.defineProperties(response, {
        type: { value: 'opaqueredirect' },
        status: { value: 0 },
      });
    net.health.mockResolvedValueOnce(response);
    await answerCard('Save');
    await screen.findByRole('alert');
    expect(net.fetch).toHaveBeenCalledWith(
      `${ORIGIN}/api/client-sessions/health`,
      expect.objectContaining({ method: 'GET', credentials: 'omit', redirect: 'manual' })
    );
    expect(net.exchange).toHaveBeenCalledOnce();
    expect(net.post).not.toHaveBeenCalled();
    expect(t.put).not.toHaveBeenCalled();
    expect(t.sdkSend).not.toHaveBeenCalled();
    expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
  }
);

it.each([
  'exchange gateway',
  'exchange offline',
  'exchange redirect',
  'exchange 401',
  'exchange 403',
  'exchange malformed',
  'exchange cancelled',
  'OpenID offline',
  'OpenID 403',
  'OpenID 429',
])('stays direct after a healthy probe when sign-in fails: %s', async (failure) => {
  const net = network();
  const first = render(view(setup()));
  await warmed();
  first.unmount();
  const t = setup();
  if (failure === 'exchange gateway')
    net.exchange.mockResolvedValue(new Response(null, { status: 503 }));
  else if (failure === 'exchange offline')
    net.exchange.mockRejectedValue(new TypeError('Network offline'));
  else if (failure === 'exchange redirect')
    net.exchange.mockRejectedValue(new TypeError('Redirect mode is set to error'));
  else if (failure === 'exchange malformed') net.exchange.mockResolvedValue(Response.json({}));
  else if (failure === 'exchange cancelled')
    net.exchange.mockImplementation(() => new Promise(() => undefined));
  else if (failure === 'OpenID offline')
    vi.mocked(t.mx.http.authedRequest).mockRejectedValue(new ConnectionError('Network offline'));
  else if (failure === 'OpenID 403' || failure === 'OpenID 429')
    vi.mocked(t.mx.http.authedRequest).mockRejectedValue(
      failure === 'OpenID 403'
        ? new MatrixError({ errcode: 'M_FORBIDDEN' }, 403)
        : new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429)
    );
  else
    net.exchange.mockResolvedValue(
      new Response(null, { status: failure === 'exchange 401' ? 401 : 403 })
    );

  const request = keyRequest();
  render(view(t, request, undefined, false));
  await answerCard('Save');
  if (failure === 'exchange cancelled') {
    await waitFor(() => expect(net.exchange).toHaveBeenCalledTimes(2));
    await act(async () => clientSessions(t.mx, ORIGIN).abortPendingSignIn());
  }
  await screen.findByRole('alert');
  expect(t.put).not.toHaveBeenCalled();
  expect(t.sdkSend).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toHaveProperty('value', SAMPLE);
  expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
  expect(net.health).toHaveBeenCalledOnce();
  expect(net.post).not.toHaveBeenCalled();

  if (failure === 'exchange offline') {
    net.link.offline = true;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved, waiting for the agent');
    expect(t.put).toHaveBeenCalledOnce();
    expect(t.sdkSend).toHaveBeenCalledOnce();
    expect(net.post).not.toHaveBeenCalled();
  }
});
