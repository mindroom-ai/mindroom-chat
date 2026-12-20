import { expect, it, vi } from 'vitest';
import { responseTargetKeys } from '../lib/mindroomHttp';
import { inspectRecallServer } from './recallServer';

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
  'rejects unavailable status %i without dispatching text',
  async (status) => {
    const { route, send, signal } = fixture();
    send.mockResolvedValue(new Response(null, { status }));
    await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  }
);

it('rejects disabled and unpinned status and never falls back', async () => {
  const { route, send, signal } = fixture();
  const disabled = Response.json({ enabled: false });
  responseTargetKeys.set(disabled, origin);
  send.mockResolvedValueOnce(disabled).mockResolvedValueOnce(Response.json(capability));
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toThrow();
  await expect(inspectRecallServer(route, origin, signal, () => true)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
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
