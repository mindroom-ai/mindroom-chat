// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ConnectionError, MatrixError, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../threads/open/test-utils/deferred';
import { clientSessions } from '../computer/clientSessions';
import { isSecretAnswerUnconfirmed } from '../computer/sendSecretRequestAnswer';
import { decodeBase64 } from '../matrix/matrixHttpEncoding';
import { P2_RESPONSE, P6_MXC } from '../matrix/matrixHttp.testFixtures';
import { HTTP_HELLO_REQUEST_TYPE, HTTP_REQUEST_TYPE } from '../matrix/matrixHttpProtocol';
import {
  VIEWER,
  ORIGIN,
  ELSEWHERE,
  HTTP,
  PATH,
  SAMPLE,
  AGENT,
  ROOM,
  pin,
  other,
  preference,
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

it.each([
  [keyRequest, 'Save', { secret: SAMPLE }, 'Saved, waiting for the agent'],
  [temporaryRequest, 'Send', { secret: SAMPLE, keep: 'memory' }, 'Sent, waiting for the agent'],
  [keyRequest, 'Decline', { decline: true }, 'Declined, waiting for the agent'],
  [temporaryRequest, 'Decline', { decline: true }, 'Declined, waiting for the agent'],
] as const)(
  'warms through Settings, reloads offline, and answers %s with %s on the exact device',
  async (makeRequest, label, body, waiting) => {
    const net = network();
    const initial = setup();
    const shell = render(view(initial, undefined, {}));
    act(() => {
      preference(ORIGIN);
    });
    await warmed();
    shell.unmount();

    net.link.offline = true;
    const offline = setup();
    offline.publish(ORIGIN);
    const request = makeRequest();
    const card = render(view(offline, request, {}));
    await answerCard(label);
    await screen.findByText(waiting);
    expect(net.post).not.toHaveBeenCalled();
    expect(offline.outbound.map(({ type }) => type)).toEqual([
      HTTP_HELLO_REQUEST_TYPE,
      HTTP_REQUEST_TYPE,
    ]);
    expect(offline.outbound[0]?.envelope).toMatchObject({ scope: 'agent', room_id: ROOM });
    const envelope = offline.outbound[1]?.envelope;
    expect(envelope).toMatchObject({ v: 1, method: 'POST', path: PATH });
    expect(envelope).not.toHaveProperty('body_mxc');
    expect(JSON.parse(new TextDecoder().decode(decodeBase64(envelope?.body_b64, 100)))).toEqual(
      body
    );
    expect(offline.put).toHaveBeenCalledTimes(2);
    expect(offline.queue).not.toHaveBeenCalled();
    expect(offline.sdkSend).not.toHaveBeenCalled();
    expect(offline.upload).not.toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain(SAMPLE);
    card.rerender(
      view(offline, { ...request, status: label === 'Decline' ? 'declined' : 'saved' }, {})
    );
    expect(screen.queryByText(waiting)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  }
);

it('uses the pin after a bounded safe probe even with a cached direct session', async () => {
  const net = network();
  const t = setup();
  render(view(t, keyRequest()));
  await warmed();
  const decline = screen.getByRole('button', { name: 'Decline' });
  await waitFor(() => expect(decline).toHaveProperty('disabled', false));
  net.link.stallHealth = true;
  vi.useFakeTimers();
  fireEvent.click(decline);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1999);
  });
  expect(t.put).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  vi.useRealTimers();
  await screen.findByText('Declined, waiting for the agent');
  expect(net.post).not.toHaveBeenCalled();
  expect(t.put).toHaveBeenCalledTimes(2);
});

it.each([ORIGIN, HTTP])('posts directly while %s is reachable', async (origin) => {
  const net = network();
  const t = setup();
  render(view(t, keyRequest(), { apiUrl: origin }));
  await answerCard('Save');
  await screen.findByText('Saved, waiting for the agent');
  expect(net.fetch).toHaveBeenCalledWith(
    `${origin}${PATH}`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ secret: SAMPLE }),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    })
  );
  expect(t.encryption).not.toHaveBeenCalled();
  if (origin === HTTP) expect(net.readPins).not.toHaveBeenCalled();
});

it.each([
  'missing',
  'expired',
  'device',
  'ed25519',
  'curve25519',
  'unsigned',
  'left',
  'unselected',
] as const)('will not start Olm when the pin/room/origin is %s', async (reason) => {
  const net = network();
  const t = setup();
  const shell = render(view(t));
  await warmed();
  if (reason === 'expired')
    vi.spyOn(Date, 'now').mockImplementation(() => new Date().getTime() + 30 * 86400_000);
  if (reason === 'missing') localStorage.clear();
  if (reason === 'device') t.devices.records = [other];
  if (reason === 'ed25519') t.devices.records = [{ ...pin, ed25519: other.curve25519 }];
  if (reason === 'curve25519') t.devices.records = [{ ...pin, curve25519: other.curve25519 }];
  if (reason === 'unsigned') t.devices.signed = false;
  if (reason === 'left')
    t.mx.getRoom(ROOM)?.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        state_key: AGENT,
        sender: AGENT,
        room_id: ROOM,
        content: { membership: 'leave' },
      }),
    ]);
  if (reason === 'unselected') t.publish(ELSEWHERE);
  net.link.offline = true;
  shell.rerender(view(t, keyRequest()));
  if (reason === 'unselected')
    await screen.findByText('Entering keys is not available on this server.');
  else {
    await answerCard('Save');
    const alert = await screen.findByRole('alert');
    if (reason === 'missing' || reason === 'expired')
      expect(alert.textContent).toContain('Connect to the chosen MindRoom server over HTTPS once');
  }
  expect(t.encryption).not.toHaveBeenCalled();
  expect(net.post).not.toHaveBeenCalled();
});

it.each(['batch', 'curve', 'rotation', 'pin cleared'] as const)(
  'refuses dispatch after encryption with %s',
  async (reason) => {
    const net = network();
    const t = setup();
    t.encryption.mockImplementation(async (...args) => {
      const result = await t.encrypt(...args);
      if (args[0] === HTTP_REQUEST_TYPE) {
        const chunk = result.batch[0]!;
        if (reason === 'batch') result.batch.push({ ...chunk, deviceId: other.device_id });
        if (reason === 'curve')
          chunk.payload.ciphertext = { [pin.curve25519]: {}, [other.curve25519]: {} };
        if (reason === 'rotation') t.devices.records = [{ ...pin, ed25519: other.curve25519 }];
        if (reason === 'pin cleared') localStorage.clear();
      }
      return result;
    });
    render(view(t, keyRequest()));
    await warmed();
    net.link.offline = true;
    await answerCard('Save');
    await screen.findByRole('alert');
    expect(t.put).toHaveBeenCalledTimes(1);
    expect(net.post).not.toHaveBeenCalled();
  }
);

it.each([4097, 3800])(
  'refuses oversized inline data (%i bytes) without a sidecar',
  async (length) => {
    const net = network();
    const t = setup();
    t.replies.hello = {
      ...t.replies.hello,
      capabilities: {
        ...P2_RESPONSE.capabilities,
        max_inline_bytes: 4096,
        max_envelope_json_bytes: 4096,
      },
    };
    render(view(t, keyRequest()));
    await warmed();
    net.link.offline = true;
    await answerCard('Save', 'x'.repeat(length));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'too large to send over Matrix'
    );
    expect(t.outbound.map(({ type }) => type)).toEqual([HTTP_HELLO_REQUEST_TYPE]);
    expect(t.upload).not.toHaveBeenCalled();
  }
);

it('keeps the field and permits a manual retry after an explicit homeserver rate limit', async () => {
  const net = network();
  const t = setup();
  const request = keyRequest();
  render(view(t, request));
  await warmed();
  net.link.offline = true;
  t.put
    .mockImplementationOnce(t.matrix)
    .mockResolvedValueOnce(
      Response.json({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, { status: 429 })
    );

  await answerCard('Save');
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Too many requests. Wait a moment and try again.'
  );
  expect(screen.getByRole('textbox')).toHaveProperty('value', SAMPLE);
  expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
  expect(t.put).toHaveBeenCalledTimes(2);
  expect(net.post).not.toHaveBeenCalled();

  // Once the homeserver accepts writes again, the next click is a fresh attempt.
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Saved, waiting for the agent');
  expect(t.put).toHaveBeenCalledTimes(4);
  expect(net.post).not.toHaveBeenCalled();
});

it.each([
  'direct refusal',
  'direct loss',
  'Matrix PUT loss',
  'Matrix unclassified 429',
  'Matrix MXC reply',
] as const)('does not switch or resubmit on %s', async (result) => {
  const net = network();
  const t = setup();
  const request = keyRequest();
  const card = render(view(t, request));
  await warmed();
  net.link.offline = result.startsWith('Matrix');
  if (result === 'direct refusal') net.post.mockResolvedValue(new Response(null, { status: 403 }));
  if (result === 'direct loss') net.post.mockRejectedValue(new TypeError('Response lost'));
  if (result === 'Matrix PUT loss')
    t.put.mockImplementationOnce(t.matrix).mockRejectedValueOnce(new TypeError('Response lost'));
  if (result === 'Matrix unclassified 429')
    t.put
      .mockImplementationOnce(t.matrix)
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
  if (result === 'Matrix MXC reply')
    t.replies.post = { status: 200, headers: {}, body_mxc: P6_MXC };
  await answerCard('Save');
  const alert = await screen.findByRole('alert');
  if (result !== 'direct refusal') {
    expect(alert.textContent).toContain('Wait for the agent');
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    if (result === 'direct loss' || result === 'Matrix PUT loss') {
      card.unmount();
      const reloaded = setup();
      render(view(reloaded, request));
      expect((await screen.findByRole('alert')).textContent).toContain('Wait for the agent');
      fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
      expect(reloaded.put).not.toHaveBeenCalled();
    }
  }
  expect(t.put).toHaveBeenCalledTimes(net.link.offline ? 2 : 0);
  expect(net.post).toHaveBeenCalledTimes(net.link.offline ? 0 : 1);
  expect(screen.queryByText('Saved, waiting for the agent')).toBeNull();
});

it.each([502, 503, 504, 'timeout'])(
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

it.each(['direct', 'matrix'] as const)(
  'holds an in-flight %s write across reload until the agent edit',
  async (carrier) => {
    const net = network();
    const first = setup();
    const request = keyRequest();
    const initial = render(view(first, request));
    await warmed();
    if (carrier === 'direct') net.post.mockImplementation(() => new Promise(() => undefined));
    else {
      net.link.offline = true;
      first.put
        .mockImplementationOnce(first.matrix)
        .mockImplementationOnce(() => new Promise(() => undefined));
    }
    await answerCard('Save');
    await waitFor(() => {
      expect(net.post).toHaveBeenCalledTimes(carrier === 'direct' ? 1 : 0);
      expect(first.put).toHaveBeenCalledTimes(carrier === 'matrix' ? 2 : 0);
    });
    expect(JSON.stringify(localStorage)).not.toContain(SAMPLE);
    expect(isSecretAnswerUnconfirmed('@another:example.org', ROOM, request.requestId)).toBe(false);
    initial.unmount();

    const reloaded = setup();
    const card = render(view(reloaded, request));
    expect((await screen.findByRole('alert')).textContent).toContain('Wait for the agent');
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(net.post).toHaveBeenCalledTimes(carrier === 'direct' ? 1 : 0);
    expect(reloaded.put).not.toHaveBeenCalled();

    vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt + 1);
    card.rerender(view(reloaded, { ...request }));
    expect(screen.queryByText('Expired')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Wait for the agent');
    card.rerender(view(reloaded, { ...request, status: 'saved' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
    card.unmount();
    render(view(setup(), { ...request, status: 'saved' }));
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  }
);

it.each([
  'exchange gateway',
  'exchange offline',
  'exchange 401',
  'exchange 403',
  'exchange malformed',
  'exchange cancelled',
  'OpenID offline',
  'OpenID 403',
  'OpenID 429',
])(
  'uses pins after a healthy probe only for connectivity failures before the POST: %s',
  async (failure) => {
    const net = network();
    const first = render(view(setup()));
    await warmed();
    first.unmount();
    const t = setup();
    if (failure === 'exchange gateway')
      net.exchange.mockResolvedValue(new Response(null, { status: 503 }));
    else if (failure === 'exchange offline')
      net.exchange.mockRejectedValue(new TypeError('Network offline'));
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

    render(view(t, keyRequest(), undefined, false));
    await answerCard('Save');
    if (failure === 'exchange cancelled') {
      await waitFor(() => expect(net.exchange).toHaveBeenCalledTimes(2));
      await act(async () => clientSessions(t.mx, ORIGIN).abortPendingSignIn());
    }
    if (['exchange gateway', 'exchange offline', 'OpenID offline'].includes(failure)) {
      await screen.findByText('Saved, waiting for the agent');
      expect(t.put).toHaveBeenCalledTimes(2);
    } else {
      await screen.findByRole('alert');
      expect(t.put).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox')).toHaveProperty('value', SAMPLE);
    }
    expect(net.health).toHaveBeenCalledOnce();
    expect(net.post).not.toHaveBeenCalled();
  }
);

it.each([
  ['probe', false],
  ['hello', false],
  ['probe', true],
  ['hello', true],
] as const)(
  'keeps a submitted answer independent of the card during %s (origin revoked: %s)',
  async (step, revoked) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    const card = render(view(t, request));
    await warmed();
    const resume = deferred<void>();
    if (step === 'probe')
      net.health.mockImplementationOnce(async () => {
        await resume.promise;
        return Response.json({ status: 'ok', service: 'mindroom' });
      });
    else {
      net.link.offline = true;
      t.put.mockImplementationOnce(async (...args) => {
        await resume.promise;
        return t.matrix(...args);
      });
    }
    await answerCard('Save');
    await waitFor(() => expect(step === 'probe' ? net.health : t.put).toHaveBeenCalledOnce());
    card.rerender(view(t, undefined, revoked ? { apiUrl: ELSEWHERE } : undefined));
    await act(async () => resume.resolve());
    await waitFor(() => {
      expect(net.post).toHaveBeenCalledTimes(!revoked && step === 'probe' ? 1 : 0);
      expect(t.put).toHaveBeenCalledTimes(step === 'probe' ? 0 : revoked ? 1 : 2);
      expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
    });
  }
);
