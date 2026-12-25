import {
  assertDispatchAuthorized,
  readRetryAfterMs,
  type DispatchAuthority,
} from '../lib/mindroomHttp';

export type RecallPurpose = 'query' | 'document';
export type RecallProviderInfo = {
  destination: string;
  model: string;
  provider: string;
  tags: string[];
};
export type RecallProvider = RecallProviderInfo & {
  signature: string;
  dimensions: number;
  maxBatch: number;
  documentIntervalMs?: number;
  embed: (
    purpose: RecallPurpose,
    texts: string[],
    signal: AbortSignal,
    authorize: DispatchAuthority
  ) => Promise<Float32Array[]>;
};
export type RecallCandidate = RecallProviderInfo & {
  probe: (signal: AbortSignal, authorize: DispatchAuthority) => Promise<RecallProvider>;
  resume: (pin: RecallPin) => Promise<RecallProvider>;
};
export type RecallPin = Pick<RecallProvider, 'signature' | 'dimensions'>;
export type RecallProviderState = 'unavailable' | 'paused' | 'changed';

export const RECALL_PROBE = 'Search embedding connection test';
export const MAX_RECALL_CHARS = 2000;
export const MAX_RECALL_REQUEST = 131072;
export const MAX_RECALL_RESPONSE = 262144;

export class RecallProviderError extends Error {
  constructor(
    readonly state: RecallProviderState = 'unavailable',
    readonly retryAfterMs?: number,
    readonly httpStatus?: number
  ) {
    super(`Recall provider ${state}`);
  }
}
/** Gateway errors use bounded network recovery, not the quota retry path. */
export const recallHttpError = (response: Response): RecallProviderError => {
  if (response.status === 502 || response.status === 504) return new RecallProviderError('paused');
  if (response.status === 429 || response.status === 503)
    return new RecallProviderError(
      'paused',
      readRetryAfterMs(response.headers.get('Retry-After')) ?? 30_000,
      response.status
    );
  return new RecallProviderError('unavailable', undefined, response.status);
};
export const authorizeRecall = (signal: AbortSignal, authorize: DispatchAuthority) => {
  signal.throwIfAborted();
  assertDispatchAuthorized(authorize);
};

export const boundedInteger = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
export const validDimensions = (value: unknown): value is number => boundedInteger(value, 8192);

export const recallInputs = (
  purpose: RecallPurpose,
  texts: string[],
  maxBatch: number,
  maxChars: number
) => {
  if (!texts.length || texts.length > (purpose === 'query' ? 1 : maxBatch))
    throw new RecallProviderError();
  return texts.map((text) => {
    const clipped = Array.from(text).slice(0, maxChars).join('');
    if (!clipped.trim()) throw new RecallProviderError();
    return clipped;
  });
};

/** Embed smaller parts in order; callers decide when a batch can be split. */
export async function splitRecallBatch(
  inputs: string[],
  embed: (inputs: string[]) => Promise<Float32Array[]>
): Promise<Float32Array[]> {
  if (inputs.length < 2) throw new RecallProviderError();
  const mid = Math.ceil(inputs.length / 2);
  const first = await embed(inputs.slice(0, mid));
  const second = await embed(inputs.slice(mid));
  return [...first, ...second];
}

export const checkedVector = (vector: Float32Array) => {
  let norm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new RecallProviderError();
    norm += value * value;
  }
  if (!norm) throw new RecallProviderError();
  return vector;
};

// Do not buffer an entire response supplied by a provider or parse error payloads.
export async function readRecallJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new RecallProviderError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode());
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new RecallProviderError();
      text += decoder.decode(part.value, { stream: true });
    }
  } catch {
    void reader.cancel().catch(() => undefined);
    throw new RecallProviderError();
  } finally {
    reader.releaseLock();
  }
}
