import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionError, HTTPError, type IOpenIDToken } from 'matrix-js-sdk';
import { ClientSessions } from '../../computer/clientSessions';
import { pollLiveCall } from './liveCallPoll';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { matrixPeerKey, responseTargetKeys } from '../../lib/mindroomHttp';
import {
  TranscriptionApiError,
  TranscriptionClient,
  isNotTranscribed,
  isUnavailable,
  type TranscriptCall,
  type TranscriptLine,
} from './api';

const API_URL = 'https://mindroom.example.org';
const ROOM_ID = '!room:example.org';
const NOW = Date.UTC(2026, 10, 7, 9, 30);

const TOKEN: IOpenIDToken = {
  access_token: 'openid',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 3600,
};

const CALL: TranscriptCall = {
  id: 'call-1',
  roomId: ROOM_ID,
  rowEventId: null,
  startedAt: '2026-11-07T09:29:00Z',
  endedAt: null,
  members: ['@ann:example.org'],
  pausedBy: null,
};

const LINE: TranscriptLine = {
  id: 'line-1',
  callId: 'call-1',
  userId: '@ann:example.org',
  saidAt: '2026-11-07T09:29:30Z',
  seconds: 1.5,
  kind: 'speech',
  text: 'Hello there',
};

type Sent = { url: string; init: RequestInit };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

/** A MindRoom server: health, client sessions, and answers for the call routes a test sets. */
const fakeServer = () => {
  const sent: Sent[] = [];
  let sessions = 0;
  /** How long a session lasts, in seconds from now. */
  const lasting = { seconds: 3600 };
  const route = vi.fn((_url: string, _init: RequestInit): Response | Promise<Response> => json({}));
  return {
    sent,
    lasting,
    route,
    request: vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      sent.push({ url, init });
      if (url === `${API_URL}/api/client-sessions/health`)
        return json({ status: 'ok', service: 'mindroom' });
      if (url === `${API_URL}/api/client-sessions`) {
        sessions += 1;
        return json({
          session_token: `session-${sessions}`,
          user_id: '@ann:example.org',
          expires_at: Math.floor(Date.now() / 1000) + lasting.seconds,
        });
      }
      return route(url, init);
    }),
    /** The requests to the call routes, without the sign-ins. */
    calls: () => sent.filter(({ url }) => url.includes('/api/call-transcripts/')),
  };
};

const bearer = ({ init }: Sent) => new Headers(init.headers).get('Authorization');

const client = (
  server: ReturnType<typeof fakeServer>,
  getOpenIdToken = vi.fn(async (): Promise<IOpenIDToken> => TOKEN)
) => ({
  getOpenIdToken,
  api: new TranscriptionClient(
    new ClientSessions({ apiUrl: API_URL, getOpenIdToken, request: server.request })
  ),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TranscriptionClient sessions', () => {
  it('signs in with an OpenID token once, then sends every request with the session as bearer', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ call: CALL }));
    const { api, getOpenIdToken } = client(server);

    await expect(api.join(ROOM_ID)).resolves.toEqual(CALL);
    await api.join(ROOM_ID);

    expect(getOpenIdToken).toHaveBeenCalledTimes(1);
    const [signIn] = server.sent;
    expect(signIn?.init.method).toBe('POST');
    expect(JSON.parse(String(signIn?.init.body))).toEqual({ openid_token: TOKEN });
    expect(server.calls().map(bearer)).toEqual(['Bearer session-1', 'Bearer session-1']);
    // No cookies go with them, and no answer is kept.
    server.sent.forEach(({ init }) => {
      expect(init.credentials).toBe('omit');
      expect(init.cache).toBe('no-store');
    });
  });

  it('signs in again and repeats the request once when the session is refused', async () => {
    const server = fakeServer();
    server.route
      .mockImplementationOnce(() => json({ detail: 'expired' }, 401))
      .mockImplementationOnce(() => json({ call: CALL }));
    const { api, getOpenIdToken } = client(server);

    await expect(api.join(ROOM_ID)).resolves.toEqual(CALL);

    expect(getOpenIdToken).toHaveBeenCalledTimes(2);
    expect(server.calls().map(bearer)).toEqual(['Bearer session-1', 'Bearer session-2']);
  });

  it('signs in again before a request once the session has run out', async () => {
    const server = fakeServer();
    server.lasting.seconds = 120;
    server.route.mockImplementation(() => json({ call: CALL }));
    const { api } = client(server);

    await api.join(ROOM_ID);
    vi.setSystemTime(NOW + 119_000);
    await api.join(ROOM_ID);

    expect(server.calls().map(bearer)).toEqual(['Bearer session-1', 'Bearer session-2']);
  });

  it('gives a sign-in without an answer up after 15 seconds, and signs in afresh next time', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ call: CALL }));
    server.request.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The request was aborted.', 'AbortError'))
          );
        })
    );
    const { api, getOpenIdToken } = client(server);

    let failure: unknown;
    const first = api.join(ROOM_ID).catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(isUnavailable(failure)).toBe(true);

    await expect(api.join(ROOM_ID)).resolves.toEqual(CALL);
    expect(getOpenIdToken).toHaveBeenCalledTimes(2);
  });

  it('counts a homeserver that cannot give a token now as unreachable, and one that will not bind it as no transcripts', async () => {
    const server = fakeServer();
    const unreachable = client(
      server,
      vi.fn(async () => {
        throw new ConnectionError('offline');
      })
    );
    const error = await unreachable.api.join(ROOM_ID).catch((reason: unknown) => reason);
    expect(isUnavailable(error)).toBe(true);
    expect(isNotTranscribed(error)).toBe(false);

    // A proxy in front of the homeserver that fails with a page that is not JSON.
    const failing = client(
      server,
      vi.fn(async () => {
        throw new HTTPError('Server returned 502 error', 502);
      })
    );
    const failed = await failing.api.join(ROOM_ID).catch((reason: unknown) => reason);
    expect(isUnavailable(failed)).toBe(true);
    expect(isNotTranscribed(failed)).toBe(false);

    const unbound = client(
      server,
      vi.fn(async () => {
        throw new Error('The homeserver does not bind sign-in tokens');
      })
    );
    const refused = await unbound.api.join(ROOM_ID).catch((reason: unknown) => reason);
    expect(isNotTranscribed(refused)).toBe(true);
    expect(server.calls()).toEqual([]);
  });

  it('counts a refused sign-in as no transcripts for this room', async () => {
    const server = fakeServer();
    server.request.mockImplementationOnce(async () => json({ detail: 'not bound' }, 403));
    const { api } = client(server);

    const error = await api.join(ROOM_ID).catch((reason: unknown) => reason);

    expect(isNotTranscribed(error)).toBe(true);
    expect(server.calls()).toEqual([]);
  });
});

describe('TranscriptionClient routes', () => {
  it('joins the room the call is in, and leaves the call by its id', async () => {
    const server = fakeServer();
    server.route.mockImplementationOnce(() => json({ call: CALL }));
    const { api } = client(server);

    await api.join(ROOM_ID);
    await api.leave('call/1');

    expect(server.calls().map(({ url, init }) => `${init.method} ${url}`)).toEqual([
      `POST ${API_URL}/api/call-transcripts/v1/rooms/!room%3Aexample.org/call`,
      `POST ${API_URL}/api/call-transcripts/v1/calls/call%2F1/leave`,
    ]);
  });

  it('leaves at once with the session it holds, and sends nothing once that has run out', async () => {
    const server = fakeServer();
    server.lasting.seconds = 120;
    server.route.mockImplementation(() => json({ call: CALL }));
    const { api } = client(server);
    await api.join(ROOM_ID);

    vi.setSystemTime(NOW + 119_000);
    void api.leaveNow('call-1');
    const leave = server.calls()[1];
    expect(leave?.url).toBe(`${API_URL}/api/call-transcripts/v1/calls/call-1/leave`);
    expect(leave?.init.keepalive).toBe(true);
    expect(leave && bearer(leave)).toBe('Bearer session-1');

    vi.setSystemTime(NOW + 120_000);
    void api.leaveNow('call-1');
    expect(server.calls()).toHaveLength(2);
  });

  it('keeps the Matrix call on its elected agent after the direct backend recovers', async () => {
    const server = fakeServer();
    server.route.mockImplementationOnce(() => {
      throw new Error('direct target is offline');
    });
    const directCall = { ...CALL, id: 'distinct-direct-call' };
    server.route.mockImplementation(() => json({ call: directCall, lines: [], names: {} }));
    const sessions = new ClientSessions({
      apiUrl: API_URL,
      getOpenIdToken: async () => TOKEN,
      request: server.request,
    });
    const targetKey = matrixPeerKey(ROOM_ID, '@mindroom_code:example.org');
    const sendNow = vi.fn(async () => undefined);
    const send = vi.fn(async (path: string, _init: RequestInit) => {
      const response = path.endsWith('/speech')
        ? json({ line: LINE })
        : json({ call: CALL, lines: [], names: {} });
      responseTargetKeys.set(response, targetKey);
      return response;
    });
    const transport = new MindroomTransport(API_URL, API_URL, sessions, {
      hasPeer: true,
      send,
      sendNow,
    });
    const api = new TranscriptionClient(transport);
    try {
      await api.live(ROOM_ID);
      const call = await api.join(ROOM_ID);
      expect(call.id).toBe(CALL.id);

      vi.setSystemTime(NOW + 31_000);
      // The first unpinned read stays on Matrix while the health probe runs off-path.
      await new TranscriptionClient(transport).live(ROOM_ID);
      expect(send).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(0);
      // A separate client can now reach and join the healthy direct backend.
      const other = new TranscriptionClient(transport);
      expect((await other.join(ROOM_ID)).id).toBe(directCall.id);
      await other.leaveNow(directCall.id);
      expect(server.calls().at(-1)?.init.keepalive).toBe(true);

      expect((await api.join(ROOM_ID)).id).toBe(call.id);
      expect((await api.live(ROOM_ID)).call?.id).toBe(call.id);
      await api.speech(call.id, { wav: new Blob(['audio']), startedAt: new Date(NOW) });
      await api.pause(call.id, true);
      await api.leave(call.id);
      await api.leaveNow(call.id);
      expect(
        send.mock.calls.slice(3).map(([path, init]) => [path.split('/').at(-1), init])
      ).toEqual(
        ['call', 'call', 'speech', 'pause', 'leave'].map((route) => [
          route,
          expect.objectContaining({ targetKey }),
        ])
      );
      expect(server.calls()).toHaveLength(3);
      expect(sendNow).toHaveBeenCalledExactlyOnceWith(
        `/api/call-transcripts/v1/calls/${CALL.id}/leave`,
        { method: 'POST', targetKey }
      );
    } finally {
      transport.dispose();
    }
  });

  it('keeps an established direct call pinned during a VPN outage, even in direct backoff', async () => {
    const server = fakeServer();
    server.route.mockImplementationOnce(() => json({ call: CALL }));
    const sessions = new ClientSessions({
      apiUrl: API_URL,
      getOpenIdToken: async () => TOKEN,
      request: server.request,
    });
    const send = vi.fn(async () => json({ call: CALL, lines: [], names: {} }));
    const transport = new MindroomTransport(API_URL, API_URL, sessions, { hasPeer: true, send });
    const api = new TranscriptionClient(transport);
    try {
      await api.join(ROOM_ID);
      server.route.mockRejectedValue(new TypeError('direct connection lost'));
      await new TranscriptionClient(transport).live(ROOM_ID); // Demote direct with an unpinned read.
      expect(send).toHaveBeenCalledOnce();
      await expect(api.live(ROOM_ID)).rejects.toMatchObject({ status: 0 });
      await expect(api.pause(CALL.id, true)).rejects.toMatchObject({
        status: 0,
        outcomeUnknown: true,
      });
      expect(server.calls().map(({ init }) => init.method)).toEqual(['POST', 'GET', 'GET', 'POST']);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      transport.dispose();
    }
  });

  it('sends a stretch as a multipart WAV file with when it started', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ line: LINE }));
    const { api } = client(server);
    const wav = new Blob([new Uint8Array(44)], { type: 'audio/wav' });
    const startedAt = new Date(Date.UTC(2026, 10, 7, 9, 29, 30, 250));

    await expect(api.speech('call-1', { wav, startedAt })).resolves.toEqual(LINE);

    const [upload] = server.calls();
    expect(upload?.url).toBe(`${API_URL}/api/call-transcripts/v1/calls/call-1/speech`);
    expect(upload?.init.method).toBe('POST');
    const form = upload?.init.body as FormData;
    expect(form.get('startedAt')).toBe('2026-11-07T09:29:30.250Z');
    const audio = form.get('audio') as File;
    expect(audio.type).toBe('audio/wav');
    expect(audio.size).toBe(44);
  });

  it('cancels each route with the signal it was given', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ call: CALL, lines: [], names: {}, line: LINE }));
    const { api } = client(server);
    const { signal } = new AbortController();

    await api.join(ROOM_ID, signal);
    await api.leave('call-1', signal);
    await api.pause('call-1', true, signal);
    await api.speech('call-1', { wav: new Blob([]), startedAt: new Date(NOW) }, signal);
    await api.live(ROOM_ID, undefined, signal);

    expect(server.calls().map(({ init }) => init.signal)).toEqual([
      signal,
      signal,
      signal,
      signal,
      signal,
    ]);
  });

  it('keeps every live row and accepts only integer labels on remote speech', async () => {
    const server = fakeServer();
    const remote = { ...LINE, speaker: 'others' };
    const gap = { ...remote, kind: 'gap', reason: 'paused' };
    const self = { ...LINE, speaker: 'self' };
    const invalid = [true, 0, 17, 1.5, '2', null];
    const numbered = [1, 16].map((remoteSpeaker) => ({ ...remote, remoteSpeaker }));
    const withIds = (lines: object[]) =>
      lines.map((line, index) => ({ ...line, id: `line-${index}` }));
    const lines = withIds([
      ...numbered,
      remote,
      ...invalid.map((remoteSpeaker) => ({ ...remote, remoteSpeaker })),
      { ...gap, remoteSpeaker: 2 },
      { ...self, remoteSpeaker: 2 },
    ]);
    server.route.mockImplementation(() => json({ call: CALL, lines, names: {} }));
    const { api } = client(server);

    expect((await api.live(ROOM_ID)).lines).toStrictEqual(
      withIds([...numbered, remote, ...invalid.map(() => remote), gap, self])
    );
  });

  it('falls back for one live poll when the direct body stalls, then polls Direct again', async () => {
    const server = fakeServer();
    const emptyLive = () => json({ call: CALL, lines: [], names: {} });
    server.route
      .mockImplementationOnce(() => new Response(new ReadableStream({})))
      .mockImplementation(emptyLive);
    const sessions = new ClientSessions({
      apiUrl: API_URL,
      getOpenIdToken: async () => TOKEN,
      request: server.request,
    });
    const send = vi.fn(async () => emptyLive());
    // Once the direct body times out, the Matrix reply can still take its own time.
    send.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 2_500);
      });
      return emptyLive();
    });
    const transport = new MindroomTransport(API_URL, API_URL, sessions, { send });
    const caller = new AbortController();
    const onLive = vi.fn();
    const onFailure = vi.fn();
    const finished = pollLiveCall(
      new TranscriptionClient(transport),
      ROOM_ID,
      2_000,
      caller.signal,
      onLive,
      onFailure
    );
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(server.calls()).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledOnce();
      expect(onLive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onLive).toHaveBeenCalledTimes(1);
      expect(onFailure).not.toHaveBeenCalled();
      expect(caller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onLive).toHaveBeenCalledTimes(2);
      expect(server.calls()).toHaveLength(2);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      caller.abort();
      await finished;
      transport.dispose();
    }
  });

  it('pauses and resumes the call, and reads the live call after a line', async () => {
    const server = fakeServer();
    const live = { call: CALL, lines: [LINE], names: { '@ann:example.org': 'Ann' } };
    server.route.mockImplementation((_url, init) =>
      init.method === 'GET' ? json(live) : json({ call: { ...CALL, pausedBy: '@ann:example.org' } })
    );
    const { api } = client(server);

    await expect(api.pause('call-1', true)).resolves.toMatchObject({
      pausedBy: '@ann:example.org',
    });
    await api.pause('call-1', false);
    await expect(api.live(ROOM_ID)).resolves.toEqual(live);
    await api.live(ROOM_ID, 'line 1');

    const [pause, resume, read, readAfter] = server.calls();
    expect(pause?.url).toBe(`${API_URL}/api/call-transcripts/v1/calls/call-1/pause`);
    expect(pause?.init.method).toBe('POST');
    expect(JSON.parse(String(pause?.init.body))).toEqual({ paused: true });
    expect(JSON.parse(String(resume?.init.body))).toEqual({ paused: false });
    expect(new Headers(pause?.init.headers).get('Content-Type')).toBe('application/json');
    expect(read?.init.method).toBe('GET');
    expect(read?.url).toBe(`${API_URL}/api/call-transcripts/v1/rooms/!room%3Aexample.org/call`);
    expect(readAfter?.url).toBe(
      `${API_URL}/api/call-transcripts/v1/rooms/!room%3Aexample.org/call?after=line%201`
    );
  });
});

describe('TranscriptionClient refusals', () => {
  it('carries the status, the code and when to try again', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() =>
      json({ error: 'Slow down.', code: 'too-many-requests' }, 429, { 'Retry-After': '3' })
    );
    const { api } = client(server);

    const error = await api.join(ROOM_ID).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(TranscriptionApiError);
    expect(error).toMatchObject({
      status: 429,
      code: 'too-many-requests',
      retryAfterMs: 3000,
      message: 'Slow down.',
    });
    expect(isUnavailable(error)).toBe(false);
  });

  it('reads Retry-After as a date too', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() =>
      json({ error: 'Later.', code: 'too-many-requests' }, 429, {
        'Retry-After': new Date(NOW + 7000).toUTCString(),
      })
    );
    const { api } = client(server);

    await expect(api.join(ROOM_ID)).rejects.toMatchObject({ retryAfterMs: 7000 });
  });

  it('counts an answer that is not JSON as unavailable', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => new Response('<html>', { status: 200 }));
    const { api } = client(server);

    const error = await api.join(ROOM_ID).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(TranscriptionApiError);
    expect(isUnavailable(error)).toBe(true);
  });

  it('counts no answer and server errors as unavailable, 403 and 404 as no transcripts', async () => {
    const server = fakeServer();
    const { api } = client(server);
    const outcome = async (answer: () => Response | Promise<Response>) => {
      server.route.mockImplementationOnce(answer);
      const error = await api.join(ROOM_ID).catch((reason: unknown) => reason);
      return { unavailable: isUnavailable(error), notTranscribed: isNotTranscribed(error) };
    };

    await expect(
      outcome(() => {
        throw new TypeError('Failed to fetch');
      })
    ).resolves.toEqual({ unavailable: true, notTranscribed: false });
    await expect(outcome(() => new Response('Bad gateway', { status: 502 }))).resolves.toEqual({
      unavailable: true,
      notTranscribed: false,
    });
    await expect(outcome(() => json({ error: 'No.', code: 'not-found' }, 404))).resolves.toEqual({
      unavailable: false,
      notTranscribed: true,
    });
    await expect(outcome(() => json({ error: 'No.', code: 'forbidden' }, 403))).resolves.toEqual({
      unavailable: false,
      notTranscribed: true,
    });
  });
});
