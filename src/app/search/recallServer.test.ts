import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { responseTargetKeys } from '../lib/mindroomHttp';
import { inspectRecallServer, recallRoomAdmission } from './recallServer';

const origin = 'https://chat.example';
const capability = {
  enabled: true,
  provider: 'compatible',
  model: 'fixture',
  tags: ['hosted'],
  dimensions: 2,
  signature: 'fixture-v1',
  maxTextsPerRequest: 16,
  maxCharsPerText: 2000,
  maxRequestBytes: 131072,
  maxResponseBytes: 262144,
};
const vector = (width = 2) => {
  const bytes = new Uint8Array(width * 4);
  new DataView(bytes.buffer).setFloat32(0, 1, true);
  return btoa(String.fromCharCode(...bytes));
};
const fixture = () => {
  const send = vi.fn().mockImplementation(() => {
    const response = Response.json(capability);
    responseTargetKeys.set(response, origin);
    return response;
  });
  return { route: { send }, send, signal: new AbortController().signal };
};

it('inspects status with dispatch authority, no text and a pinned HTTPS carrier', async () => {
  const { route, signal, send } = fixture();
  const authorize = () => true;
  const candidate = await inspectRecallServer(route, origin, signal, authorize);
  expect(candidate).toMatchObject({ destination: origin, model: 'fixture', tags: ['hosted'] });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    '/api/recall/v1/status',
    expect.objectContaining({
      method: 'GET',
      carrier: 'direct',
      targetKey: origin,
      redirect: 'error',
    }),
    authorize
  );
  expect(send.mock.calls[0]?.[1]).not.toHaveProperty('body');
});

it.each([401, 403, 404])(
  'preserves HTTP status %i without changing the unavailable state or dispatching text',
  async (status) => {
    const { route, send, signal } = fixture();
    const response = new Response(null, { status });
    responseTargetKeys.set(response, origin);
    send.mockResolvedValueOnce(response);
    await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toMatchObject({
      state: 'unavailable',
      httpStatus: status,
    });
    expect(send).toHaveBeenCalledTimes(1);
  }
);

it.each([false, undefined, 'true'])('recognizes disabled status (enabled: %j)', async (enabled) => {
  const { route, send, signal } = fixture();
  const disabled = Response.json({ enabled });
  responseTargetKeys.set(disabled, origin);
  send.mockResolvedValueOnce(disabled);
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toMatchObject({
    name: 'RecallServerDisabled',
    state: 'unavailable',
  });
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects unpinned status and never falls back', async () => {
  const { route, send, signal } = fixture();
  send.mockResolvedValueOnce(Response.json(capability));
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toMatchObject({
    state: 'changed',
  });
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects a mismatched v1 input limit during inspection without sending any text', async () => {
  const { route, send, signal } = fixture();
  const response = Response.json({ ...capability, maxCharsPerText: 799 });
  responseTargetKeys.set(response, origin);
  send.mockResolvedValueOnce(response);
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' });
});

it('pins the advertised signature and rejects width drift and malformed base64', async () => {
  const { route, send, signal } = fixture();
  const candidate = await inspectRecallServer(route, origin, signal, () => true);
  const answer = (dimensions: number, data: string) => {
    const response = Response.json({
      signature: capability.signature,
      dimensions,
      vectors: [data],
    });
    responseTargetKeys.set(response, origin);
    return response;
  };
  send.mockResolvedValueOnce(answer(2, vector()));
  const provider = await candidate.probe(signal, () => true);
  expect(provider.dimensions).toBe(2);
  expect(JSON.parse(String(send.mock.calls[1]?.[1].body))).toEqual({
    purpose: 'query',
    texts: ['Search embedding connection test'],
    expectedSignature: capability.signature,
  });
  send.mockResolvedValueOnce(answer(3, vector(3))).mockResolvedValueOnce(answer(2, 'not base64'));
  await expect(provider.embed('query', ['Question'], signal, () => true)).rejects.toMatchObject({
    state: 'changed',
  });
  await expect(provider.embed('query', ['Question'], signal, () => true)).rejects.toMatchObject({
    state: 'unavailable',
  });
});

it('does not dispatch once approval has been revoked', async () => {
  const { route, send, signal } = fixture();
  const candidate = await inspectRecallServer(route, origin, signal, () => true);
  await expect(candidate.probe(signal, () => false)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it('splits by the advertised request cap before dispatch and rejects an oversized single input', async () => {
  const { route, send, signal } = fixture();
  const status = Response.json({ ...capability, maxRequestBytes: 160 });
  responseTargetKeys.set(status, origin);
  send.mockResolvedValueOnce(status);
  const allow = () => true;
  const candidate = await inspectRecallServer(route, origin, signal, allow);
  const provider = await candidate.resume(capability);
  const docs = ['文'.repeat(12), '字'.repeat(12), '句'.repeat(12)];
  send.mockImplementation((_path, init) => {
    const { texts } = JSON.parse(String(init.body)) as { texts: string[] };
    const response = Response.json({
      signature: capability.signature,
      dimensions: 2,
      vectors: texts.map(() => vector()),
    });
    responseTargetKeys.set(response, origin);
    return response;
  });
  await expect(provider.embed('document', docs, signal, allow)).resolves.toHaveLength(3);
  expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)).texts)).toEqual([
    docs.slice(0, 2),
    docs.slice(2),
  ]);
  await expect(provider.embed('document', ['文'.repeat(100)], signal, allow)).rejects.toMatchObject(
    {
      state: 'unavailable',
    }
  );
  expect(send).toHaveBeenCalledTimes(3);
});

it('splits a rejected document batch on the same carrier, never a single query', async () => {
  const { route, send, signal } = fixture();
  const candidate = await inspectRecallServer(route, origin, signal, () => true);
  const provider = await candidate.resume(capability);
  const rejected = () => {
    const response = new Response(null, { status: 413 });
    responseTargetKeys.set(response, origin);
    return response;
  };
  const accepted = () => {
    const response = Response.json({
      signature: capability.signature,
      dimensions: 2,
      vectors: [vector()],
    });
    responseTargetKeys.set(response, origin);
    return response;
  };
  send
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(accepted());
  await expect(
    provider.embed('document', ['First', 'Second'], signal, () => true)
  ).resolves.toHaveLength(2);
  expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)).texts)).toEqual([
    ['First', 'Second'],
    ['First'],
    ['Second'],
  ]);
  send.mockResolvedValueOnce(rejected());
  await expect(provider.embed('query', ['Question'], signal, () => true)).rejects.toMatchObject({
    state: 'unavailable',
  });
  expect(send).toHaveBeenCalledTimes(5);
});

it('keeps the explicitly chosen admission room on status, probe and resumed embeds', async () => {
  const { route, signal, send } = fixture();
  const roomId = '!provider:example.test';
  let joined = true;
  const admission = { roomId, current: () => joined };
  const embedResponse = () => {
    const response = Response.json({
      signature: capability.signature,
      dimensions: 2,
      vectors: [vector()],
    });
    responseTargetKeys.set(response, origin);
    return response;
  };
  const candidate = await inspectRecallServer(route, origin, signal, () => true, admission);
  send.mockResolvedValueOnce(embedResponse());
  await candidate.probe(signal, () => true);
  const resume = await inspectRecallServer(route, origin, signal, () => true, admission);
  const provider = await resume.resume(capability);
  send.mockResolvedValueOnce(embedResponse());
  await provider.embed('document', ['Downloaded reply'], signal, () => true);
  expect(
    send.mock.calls.map(([path]) => new URL(String(path), origin).searchParams.get('room_id'))
  ).toEqual([roomId, roomId, roomId, roomId]);
  joined = false;
  await expect(inspectRecallServer(route, origin, signal, () => true, admission)).rejects.toThrow();
  await expect(provider.embed('query', ['Question'], signal, () => true)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(4);
});

it('rechecks the room at actual dispatch, even after the request started waiting for sign-in', async () => {
  const { route, signal, send } = fixture();
  let joined = true;
  const admission = { roomId: '!provider:example.test', current: () => joined };
  const candidate = await inspectRecallServer(route, origin, signal, () => true, admission);
  const provider = await candidate.resume(capability);
  send.mockImplementationOnce((_path, _init, authorize: () => boolean) => {
    joined = false;
    expect(authorize()).toBe(false);
    return Promise.reject(new Error('Dispatch canceled'));
  });
  await expect(provider.embed('query', ['Question'], signal, () => true)).rejects.toThrow(
    'Dispatch canceled'
  );
});

it('only admits the exact origin from a joined agent in the selected joined room', () => {
  const reader = '@reader:example.test';
  const agent = '@mindroom_fixture:example.test';
  const roomId = '!provider:example.test';
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId: reader });
  const room = new Room(roomId, mx, reader);
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => (id === roomId ? room : null));
  room.updateMyMembership(KnownMembership.Join);
  const member = (membership: KnownMembership) =>
    new MatrixEvent({
      type: 'm.room.member',
      room_id: roomId,
      state_key: agent,
      sender: agent,
      content: { membership },
    });
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'io.mindroom.server',
      room_id: roomId,
      state_key: agent,
      sender: agent,
      content: { api_origin: origin },
    }),
  ]);
  const choice = recallRoomAdmission(mx, origin, roomId);
  expect(choice.current()).toBe(false);
  room.currentState.setStateEvents([member(KnownMembership.Join)]);
  expect(choice.current()).toBe(true);
  expect(recallRoomAdmission(mx, 'https://different.example', roomId).current()).toBe(false);
  expect(recallRoomAdmission(mx, origin, '!unrelated:example.test').current()).toBe(false);
  room.currentState.setStateEvents([member(KnownMembership.Leave)]);
  expect(choice.current()).toBe(false);
  room.currentState.setStateEvents([member(KnownMembership.Join)]);
  room.updateMyMembership(KnownMembership.Leave);
  expect(choice.current()).toBe(false);
});

it.each([502, 504])('pauses direct status and document dispatch on gateway %i', async (status) => {
  const { route, send, signal } = fixture();
  const gateway = () => {
    const response = new Response(null, { status, headers: { 'Retry-After': '1000' } });
    responseTargetKeys.set(response, origin);
    return response;
  };
  send.mockResolvedValueOnce(gateway());
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toMatchObject({
    state: 'paused',
    retryAfterMs: undefined,
  });
  const candidate = await inspectRecallServer(route, origin, signal, () => true);
  const provider = await candidate.resume(capability);
  send.mockResolvedValueOnce(gateway());
  await expect(provider.embed('document', ['Notes'], signal, () => true)).rejects.toMatchObject({
    state: 'paused',
    retryAfterMs: undefined,
  });
});
