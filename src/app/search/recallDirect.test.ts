import { afterEach, expect, it, vi } from 'vitest';
import { customRecallCandidate } from './recallDirect';
import { MAX_RECALL_REQUEST } from './recallProvider';

const config = {
  endpoint: 'https://embeddings.example/v1/embeddings',
  model: 'fixture',
  queryPrefix: 'query: ',
  documentPrefix: 'passage: ',
};
const signal = new AbortController().signal;
const allow = () => true;
const response = (data = [{ index: 0, embedding: [1, 0] }]) => Response.json({ data });
const documentPrefix = '界'.repeat(2000);
const documents = Array.from({ length: 16 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(800));
afterEach(() => vi.unstubAllGlobals());

it.each([
  'http://192.168.1.3/embed',
  'https://username@embeddings.example/embed',
  'https://embeddings.example/embed?flag=1',
  'https://embeddings.example/embed#hash',
])('rejects unsafe endpoint %s', (endpoint) => {
  expect(() => customRecallCandidate({ ...config, endpoint })).toThrow();
});

it.each(['http://127.0.0.1:4040/embed', 'http://[::1]:4040/embed', config.endpoint])(
  'probes only synthetic input at %s with no cookies or redirects',
  async (endpoint) => {
    const fetch = vi.fn().mockImplementation(() => response());
    vi.stubGlobal('fetch', fetch);
    const provider = await customRecallCandidate({ ...config, endpoint }).probe(signal, allow);
    expect(provider.dimensions).toBe(2);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      endpoint,
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      })
    );
    expect(fetch.mock.calls[0]?.[1].headers.has('Authorization')).toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body))).toEqual({
      model: 'fixture',
      input: ['query: Search embedding connection test'],
      encoding_format: 'float',
    });
  }
);

it('orders rows, pins width and does not send after revocation', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(
      response([
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ])
    );
  vi.stubGlobal('fetch', fetch);
  const provider = await customRecallCandidate(config).probe(signal, allow);
  await expect(provider.embed('document', ['one', 'two'], signal, allow)).resolves.toEqual([
    Float32Array.of(1, 0),
    Float32Array.of(0, 1),
  ]);
  await expect(provider.embed('query', ['no'], signal, () => false)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('splits an oversized prefixed UTF-8 batch before fetch and preserves order', async () => {
  const submitted: string[][] = [];
  const fetch = vi.fn((_url: string, { body }: { body: string }) => {
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(MAX_RECALL_REQUEST);
    const { input } = JSON.parse(body) as { input: string[] };
    submitted.push(input);
    return response(
      input
        .map((text, index) => ({
          index,
          embedding: [documents.indexOf(text.slice(documentPrefix.length)) + 1, 0],
        }))
        .reverse()
    );
  });
  fetch.mockImplementationOnce(() => response());
  vi.stubGlobal('fetch', fetch);
  const provider = await customRecallCandidate({ ...config, documentPrefix }).probe(signal, allow);
  expect(provider.maxBatch).toBe(documents.length);
  const prefixed = documents.map((text) => documentPrefix + text);
  const unsplit = JSON.stringify({
    model: config.model,
    input: prefixed,
    encoding_format: 'float',
  });
  expect(new TextEncoder().encode(unsplit).length).toBeGreaterThan(MAX_RECALL_REQUEST);
  await expect(provider.embed('document', documents, signal, allow)).resolves.toEqual(
    documents.map((_, i) => Float32Array.of(i + 1, 0))
  );
  expect(submitted).toHaveLength(2);
  expect(submitted.flat()).toEqual(prefixed);
});

it.each(['revocation', 'abort', '413'])('does not send a second part after %s', async (stop) => {
  const controller = new AbortController();
  let allowed = true;
  const first =
    stop === '413'
      ? new Response(null, { status: 413 })
      : response(documents.slice(0, 8).map((_, index) => ({ index, embedding: [1, 0] })));
  const authorize = () => {
    // Let the first response pass its final authority check, then stop the next dispatch.
    const current = allowed;
    if (first.bodyUsed && stop === 'revocation') allowed = false;
    if (first.bodyUsed && stop === 'abort') controller.abort();
    return current;
  };
  const fetch = vi.fn(() => first).mockImplementationOnce(() => response());
  vi.stubGlobal('fetch', fetch);
  const provider = await customRecallCandidate({ ...config, documentPrefix }).probe(signal, allow);
  await expect(
    provider.embed('document', documents, controller.signal, authorize)
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2); // The probe and the first part only.
});

it('rejects redirects and derives different consent identities for literal prefix changes', async () => {
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => response())
    .mockImplementationOnce(() => response())
    .mockResolvedValueOnce(Response.redirect('https://elsewhere.example'));
  vi.stubGlobal('fetch', fetch);
  const first = await customRecallCandidate(config).probe(signal, allow);
  const second = await customRecallCandidate({ ...config, documentPrefix: 'document:' }).probe(
    signal,
    allow
  );
  expect(first.signature).not.toBe(second.signature);
  await expect(first.embed('query', ['no retry'], signal, allow)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('keeps the custom consent identity on plain HTTP LAN Chat', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response())
  );
  const provider = await customRecallCandidate(config).probe(signal, allow);
  const { crypto } = globalThis;
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  await expect(customRecallCandidate(config).resume(provider)).resolves.toMatchObject({
    signature: provider.signature,
  });
});
