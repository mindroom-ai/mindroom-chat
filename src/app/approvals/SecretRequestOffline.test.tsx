// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../threads/open/test-utils/deferred';
import { readSecretRequestPins } from '../computer/secretRequestPins';
import { isSecretAnswerUnconfirmed } from '../computer/sendSecretRequestAnswer';
import { decodeBase64 } from '../matrix/matrixHttpEncoding';
import { P2_RESPONSE, P6_MXC } from '../matrix/matrixHttp.testFixtures';
import { MatrixHttpCarrier } from '../matrix/matrixHttpTransport';
import {
  HTTP_HELLO_RESPONSE_TYPE,
  HTTP_HELLO_REQUEST_TYPE,
  HTTP_REQUEST_TYPE,
} from '../matrix/matrixHttpProtocol';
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

it.each(['route', 'size', 'epoch', 'revoked trust'] as const)(
  'enforces the pinned carrier policy for %s',
  async (failure) => {
    const t = setup();
    let pins = [pin];
    const carrier = new MatrixHttpCarrier(t.mx, {
      scope: 'agent',
      roomId: ROOM,
      agentUserId: AGENT,
      pinned: { pins: () => pins, beforeDispatch: () => undefined },
    });
    t.replies.post = { error: { code: 'epoch_mismatch', message: 'Restarted.', retryable: true } };
    try {
      const init = {
        method: 'POST',
        body: 'x'.repeat(failure === 'size' ? 24_577 : 1),
        idempotent: failure === 'epoch',
      };
      if (failure === 'route') {
        for (const path of [
          '/api/reminders',
          `${PATH}?extra=1`,
          PATH.replace('/secret-requests/', '?/secret-requests/'),
        ])
          expect((await carrier.send(path, init)).status).toBe(404);
      } else if (failure === 'revoked trust') {
        pins = [pin, other];
        t.encryption.mockImplementation(async (...args) => {
          const encrypted = await t.encrypt(...args);
          pins = [other];
          return encrypted;
        });
        await expect(carrier.send(PATH, init)).rejects.toMatchObject({ status: 0 });
        expect(t.encryption).toHaveBeenCalledOnce();
      } else
        await expect(carrier.send(PATH, init)).rejects.toMatchObject({
          status: failure === 'size' ? 413 : 409,
        });
      expect(t.sdkSend).not.toHaveBeenCalled();
      expect(t.put).toHaveBeenCalledTimes(failure === 'epoch' ? 2 : failure === 'size' ? 1 : 0);
      expect(t.upload).not.toHaveBeenCalled();
    } finally {
      carrier.dispose();
    }
  }
);

it('dispatches a pinned answer while four ordinary exchanges are unanswered', async () => {
  vi.useFakeTimers();
  const t = setup();
  t.devices.records = [pin];
  t.sdkSend.mockImplementation(async () => {
    t.deliver(HTTP_HELLO_RESPONSE_TYPE, {
      ...P2_RESPONSE,
      request_id: t.outbound[0]?.envelope.request_id,
    });
    return {};
  });
  const target = { scope: 'agent', roomId: ROOM, agentUserId: AGENT } as const;
  const ordinary = new MatrixHttpCarrier(t.mx, target);
  const pinned = new MatrixHttpCarrier(t.mx, {
    ...target,
    pinned: { pins: () => [pin], beforeDispatch: () => undefined },
  });
  const pending = Array.from({ length: 4 }, () => {
    t.put.mockResolvedValueOnce(Response.json({}));
    return ordinary.send('/api/plugins');
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(t.put).toHaveBeenCalledTimes(4);
    const answer = pinned.send(PATH, { method: 'POST', body: JSON.stringify({ secret: SAMPLE }) });
    pending.push(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.put).toHaveBeenCalledTimes(6);
    expect((await answer).status).toBe(204);
  } finally {
    ordinary.dispose();
    pinned.dispose();
    await Promise.allSettled(pending);
  }
});

it('rediscovers a replacement pin before sending the answer once', async () => {
  let selected = pin;
  const t = setup(() => selected);
  const beforeDispatch = vi.fn();
  const carrier = new MatrixHttpCarrier(t.mx, {
    scope: 'agent',
    roomId: ROOM,
    agentUserId: AGENT,
    pinned: { pins: () => [selected], beforeDispatch },
  });
  t.encryption.mockImplementation(async (...args) => {
    const encrypted = await t.encrypt(...args);
    if (args[0] === HTTP_REQUEST_TYPE) {
      selected = other;
      t.devices.records = [other];
    }
    return encrypted;
  });
  try {
    expect((await carrier.send(PATH, { method: 'POST', body: SAMPLE })).status).toBe(204);
    expect(t.outbound.map(({ type }) => type)).toEqual([
      HTTP_HELLO_REQUEST_TYPE,
      HTTP_REQUEST_TYPE,
      HTTP_HELLO_REQUEST_TYPE,
      HTTP_REQUEST_TYPE,
    ]);
    expect(t.put).toHaveBeenCalledTimes(3);
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(t.sdkSend).not.toHaveBeenCalled();
  } finally {
    carrier.dispose();
  }
});

it('answers on the pinned device even if the agent has over 256 signed devices', async () => {
  const net = network();
  const t = setup();
  t.devices.records = [
    ...Array.from({ length: 256 }, (_, i) => ({ ...other, device_id: `OTHER-${i}` })),
    pin,
  ];
  render(view(t, keyRequest()));
  await warmed();
  net.link.offline = true;
  await answerCard('Save');
  await screen.findByText('Saved, waiting for the agent');
  expect(t.put).toHaveBeenCalledTimes(2);
  expect(t.sdkSend).not.toHaveBeenCalled();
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
    const shell = render(view(initial, undefined, {}, true, 'pending'));
    act(() => {
      preference(ORIGIN);
    });
    await warmed();
    shell.unmount();

    net.link.offline = true;
    const offline = setup();
    offline.publish(ORIGIN);
    const request = makeRequest();
    const card = render(view(offline, request, {}, true, 'pending'));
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

it.each([{}, 'unavailable', () => undefined] as const)(
  'waits for fresh deployment trust: %s',
  async (authority) => {
    const net = network();
    const initial = render(view(setup()));
    await warmed();
    initial.unmount();
    net.exchange.mockClear();
    net.readPins.mockClear();
    const t = setup();
    const request = keyRequest();
    const card = render(view(t, request, undefined, true, 'pending'));
    await act(async () => {});
    const decline = screen.getByRole('button', { name: 'Decline' });
    expect(decline).toHaveProperty('disabled', true);
    fireEvent.click(decline);
    expect(readSecretRequestPins(VIEWER, ORIGIN)).toEqual([pin]);
    expect(net.exchange).not.toHaveBeenCalled();
    expect(net.health).not.toHaveBeenCalled();
    expect(net.readPins).not.toHaveBeenCalled();
    expect(t.put).not.toHaveBeenCalled();

    card.rerender(view(t, request, undefined, true, authority));
    await act(async () => {});
    expect(net.exchange).not.toHaveBeenCalled();
    expect(net.readPins).not.toHaveBeenCalled();
    if (typeof authority === 'object') {
      expect(readSecretRequestPins(VIEWER, ORIGIN)).toEqual([]);
      expect(screen.queryByRole('textbox')).toBeNull();
    } else {
      net.link.offline = true;
      await answerCard('Decline');
      await screen.findByText('Declined, waiting for the agent');
      expect(t.put).toHaveBeenCalledTimes(2);
    }
    expect(net.post).not.toHaveBeenCalled();
  }
);

it.each([
  ['timeout', ORIGIN],
  [521, ORIGIN],
  [521, 'https://localhost:8765'],
] as const)(
  'uses the pin when the safe probe fails with %s at %s even with a cached session',
  async (failure, origin) => {
    const net = network();
    const t = setup();
    render(view(t, keyRequest(), { apiUrl: origin }));
    await warmed(origin);
    if (failure === 'timeout') {
      const decline = screen.getByRole('button', { name: 'Decline' });
      await waitFor(() => expect(decline).toHaveProperty('disabled', false));
      net.link.stallHealth = true;
      vi.useFakeTimers();
      fireEvent.click(decline);
      await act(() => vi.advanceTimersByTimeAsync(1999));
      expect(t.put).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1));
      vi.useRealTimers();
    } else {
      net.health.mockResolvedValueOnce(new Response(null, { status: failure }));
      await answerCard('Decline');
    }
    await screen.findByText('Declined, waiting for the agent');
    expect(net.post).not.toHaveBeenCalled();
    expect(t.outbound.map(({ type }) => type)).toEqual([
      HTTP_HELLO_REQUEST_TYPE,
      HTTP_REQUEST_TYPE,
    ]);
    expect(t.put).toHaveBeenCalledTimes(2);
  }
);

it.each([
  [ORIGIN, 200],
  [HTTP, 200],
  [ORIGIN, 404],
] as const)('posts directly to %s after a %i health response', async (origin, status) => {
  const net = network();
  net.health.mockResolvedValueOnce(new Response(null, { status }));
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

it.each([1, 2])(
  'permits a manual retry after an explicit homeserver rate limit on PUT %i',
  async (put) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    render(view(t, request));
    await warmed();
    net.link.offline = true;
    if (put === 2) t.put.mockImplementationOnce(t.matrix);
    t.put.mockResolvedValueOnce(
      Response.json({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, { status: 429 })
    );

    await answerCard('Save');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Too many requests. Wait a moment and try again.'
    );
    expect(screen.getByRole('textbox')).toHaveProperty('value', SAMPLE);
    expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
    expect(t.put).toHaveBeenCalledTimes(put);
    expect(net.post).not.toHaveBeenCalled();

    // Once the homeserver accepts writes again, the next click is a fresh attempt.
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved, waiting for the agent');
    expect(t.put).toHaveBeenCalledTimes(put + 2);
    expect(net.post).not.toHaveBeenCalled();
  }
);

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
  ['probe', 'Decline', 401, undefined],
  ['POST', 'Decline', 401, undefined],
  ['POST', 'Save', 204, 'Saved, waiting for the agent'],
  ['POST', 'Save', 204, 'unknown'],
  ['POST', 'Decline', 204, 'Declined, waiting for the agent'],
  ['POST', 'Save', 404, 'This request is no longer active. Ask the agent again.'],
] as const)(
  'observes the same attempt when remounted during %s: %s receives %i',
  async (step, label, status, receipt) => {
    const net = network();
    const t = setup();
    const request = keyRequest();
    const card = render(view(t, request));
    await warmed();
    const resume = deferred<Response>();
    if (step === 'probe') net.post.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const stalled = step === 'probe' ? net.health : net.post;
    stalled.mockReturnValueOnce(resume.promise);
    await answerCard(label);
    await waitFor(() => expect(stalled).toHaveBeenCalledOnce());
    card.rerender(view(t));
    card.rerender(view(t, request));

    const decline = screen.getByRole('button', { name: 'Decline' });
    expect(decline.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(decline);
    if (receipt === 'unknown')
      vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
        throw new Error('Marker update refused');
      });
    await act(async () =>
      resume.resolve(
        status === 404
          ? Response.json({ detail: 'This request is no longer active.' }, { status })
          : new Response(null, { status: step === 'probe' ? 200 : status })
      )
    );
    expect(net.post).toHaveBeenCalledOnce();
    expect(net.health).toHaveBeenCalledOnce();
    if (receipt === 'unknown') {
      expect(screen.getByRole('alert').textContent).toContain('Wait for the agent');
      expect(decline.getAttribute('aria-disabled')).toBe('true');
      expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(true);
      return;
    }
    if (receipt) {
      expect(screen.getByRole('status').textContent).toBe(receipt);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
      return;
    }
    expect(isSecretAnswerUnconfirmed(VIEWER, ROOM, request.requestId)).toBe(false);
    expect(decline.hasAttribute('aria-disabled')).toBe(false);
    fireEvent.click(decline);
    await screen.findByText('Declined, waiting for the agent');
    expect(net.post).toHaveBeenCalledTimes(2);
    expect(t.put).not.toHaveBeenCalled();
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
