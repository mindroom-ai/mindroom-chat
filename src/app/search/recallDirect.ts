import { isLoopbackOrigin } from '../computer/agentServer';
import { Capacitor } from '@capacitor/core';
import { abortDeadline } from '../lib/combineAbortSignals';
import { sha256 } from '../lib/sha256';
import { isRecord } from '../lib/isRecord';
import type { DispatchAuthority } from '../lib/mindroomHttp';
import {
  authorizeRecall,
  checkedVector,
  MAX_RECALL_CHARS,
  MAX_RECALL_REQUEST,
  MAX_RECALL_RESPONSE,
  readRecallJson,
  recallHttpError,
  recallInputs,
  RECALL_PROBE,
  RecallProviderError,
  splitRecallBatch,
  validDimensions,
  type RecallCandidate,
  type RecallProvider,
  type RecallPurpose,
} from './recallProvider';

export type CustomRecallSettings = {
  endpoint: string;
  model: string;
  dimensions?: number;
  queryPrefix: string;
  documentPrefix: string;
  needsKey?: boolean;
};

export function customRecallCandidate(settings: CustomRecallSettings, key = ''): RecallCandidate {
  const { model, dimensions, queryPrefix, documentPrefix, needsKey } = settings;
  const url = new URL(settings.endpoint.trim());
  if (
    !/^https?:\/\//i.test(settings.endpoint.trim()) ||
    /[?#]/.test(url.href) ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        !Capacitor.isNativePlatform() &&
        isLoopbackOrigin(url.origin)
      )) ||
    !model.trim() ||
    model.length > 512 ||
    queryPrefix.length > 2000 ||
    documentPrefix.length > 2000 ||
    (dimensions !== undefined && !validDimensions(dimensions)) ||
    (needsKey && !key)
  )
    throw new RecallProviderError();
  const info = { destination: url.href, provider: 'OpenAI-compatible', model, tags: [] };
  const fingerprint = async (width: number) => {
    const bytes = new TextEncoder().encode(
      JSON.stringify([url.href, model, dimensions, queryPrefix, documentPrefix, width])
    );
    const digest = await sha256(bytes);
    return `custom-v1:${btoa(String.fromCharCode(...digest))}`;
  };
  const maxBatch = (width: number) =>
    Math.max(1, Math.min(16, Math.floor((MAX_RECALL_RESPONSE - 1024) / (width * 26 + 64))));
  const embedInputs = async (
    input: string[],
    signal: AbortSignal,
    authorize: DispatchAuthority,
    width?: number
  ): Promise<Float32Array[]> => {
    const body = JSON.stringify({ model, input, encoding_format: 'float', dimensions });
    if (new TextEncoder().encode(body).length > MAX_RECALL_REQUEST) {
      return splitRecallBatch(input, (part) => {
        authorizeRecall(signal, authorize);
        return embedInputs(part, signal, authorize, width);
      });
    }
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (key) headers.set('Authorization', `Bearer ${key}`);
    const deadline = abortDeadline(30_000, signal);
    try {
      const response = await fetch(url.href, {
        method: 'POST',
        headers,
        body,
        signal: deadline.signal,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      });
      authorizeRecall(deadline.signal, authorize);
      const changedTarget = response.redirected || (response.url && response.url !== url.href);
      if (changedTarget || !response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw changedTarget ? new RecallProviderError() : recallHttpError(response);
      }
      const payload = await readRecallJson(response, MAX_RECALL_RESPONSE);
      authorizeRecall(deadline.signal, authorize);
      if (
        !isRecord(payload) ||
        !Array.isArray(payload.data) ||
        payload.data.length !== input.length
      )
        throw new RecallProviderError();
      const vectors = new Map<number, Float32Array>();
      for (const row of payload.data as unknown[]) {
        if (
          !isRecord(row) ||
          typeof row.index !== 'number' ||
          !Number.isInteger(row.index) ||
          row.index < 0 ||
          row.index >= input.length ||
          vectors.has(row.index) ||
          !Array.isArray(row.embedding) ||
          !validDimensions(row.embedding.length) ||
          !row.embedding.every((n) => typeof n === 'number' && Number.isFinite(n))
        )
          throw new RecallProviderError();
        if ((width ?? dimensions) !== undefined && row.embedding.length !== (width ?? dimensions))
          throw new RecallProviderError('changed');
        vectors.set(row.index, checkedVector(Float32Array.from(row.embedding)));
      }
      return input.map((_, i) => vectors.get(i)!);
    } catch (error) {
      if (!signal.aborted && authorize() && (error instanceof TypeError || deadline.expired()))
        throw new RecallProviderError('paused');
      throw error;
    } finally {
      deadline.stop();
    }
  };
  const embed = async (
    purpose: RecallPurpose,
    texts: string[],
    signal: AbortSignal,
    authorize: DispatchAuthority,
    width?: number
  ) => {
    authorizeRecall(signal, authorize);
    const prefix = purpose === 'query' ? queryPrefix : documentPrefix;
    const input = recallInputs(purpose, texts, width ? maxBatch(width) : 1, MAX_RECALL_CHARS).map(
      (text) => prefix + text
    );
    return embedInputs(input, signal, authorize, width);
  };
  const pinned = (width: number, signature: string): RecallProvider => ({
    ...info,
    dimensions: width,
    signature,
    maxBatch: maxBatch(width),
    embed: (purpose, texts, signal, authorize) => embed(purpose, texts, signal, authorize, width),
  });
  return {
    ...info,
    probe: async (signal, authorize) => {
      const vectors = await embed('query', [RECALL_PROBE], signal, authorize);
      const width = vectors[0]!.length;
      return pinned(width, await fingerprint(width));
    },
    resume: async (pin) => {
      if (!validDimensions(pin.dimensions) || pin.signature !== (await fingerprint(pin.dimensions)))
        throw new RecallProviderError('changed');
      return pinned(pin.dimensions, pin.signature);
    },
  };
}
