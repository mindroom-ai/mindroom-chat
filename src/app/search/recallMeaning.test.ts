// @vitest-environment jsdom
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { createRecallMeaning } from './recallMeaning';
import { RecallProviderError, type RecallProvider } from './recallProvider';

const createRuntime = (allowed: () => boolean, drift = vi.fn()) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  const history = {
    worker: { stop: vi.fn(), send: vi.fn() },
    entries: new Map(),
    current: vi.fn(() => false),
    evidence: vi.fn(),
  };
  const meaning = createRecallMeaning(mx, 'fixture', history, allowed, vi.fn(), drift);
  return meaning;
};
const testProvider = (embed: RecallProvider['embed']): RecallProvider => ({
  destination: 'https://embedding.example',
  provider: 'fixture',
  model: 'fixture',
  tags: [],
  signature: 'fixture',
  dimensions: 2,
  maxBatch: 4,
  embed,
});
afterEach(() => vi.unstubAllGlobals());

it('does not dispatch a query after the account revokes consent', async () => {
  let approved = true;
  const meaning = createRuntime(() => approved);
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toEqual(Float32Array.of(1, 0));
    approved = false;
    await expect(meaning.query('should not leave the device', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});

it('invalidates the provider after width drift and does not dispatch again', async () => {
  const review = vi.fn();
  const meaning = createRuntime(() => true, review);
  const embed = vi.fn(async () => {
    throw new RecallProviderError('changed');
  });
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toBeUndefined();
    expect(review).toHaveBeenCalledOnce();
    expect(meaning.status()).toMatchObject({ state: 'changed', ready: false });
    await expect(meaning.query('another question', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});
