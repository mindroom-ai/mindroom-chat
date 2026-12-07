import { isMindroomAbort, MindroomServerError, untilAborted } from '../../computer/clientSessions';
import { MatrixHttpDiscoveryError } from '../../lib/mindroomRequestError';
import type { MindroomFetch } from '../../computer/mindroomTransport';
import {
  readMindroomJson,
  readMindroomResponse,
  responseTargetKeys,
  type MindroomRequestInit,
} from '../../lib/mindroomHttp';
import { createDictationRateBudget, type DictationRateBudget } from './dictationRefinement';

const API_PATH = '/api/dictation/v1';
export const DICTATION_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
const TRANSIENT_CACHE_TTL_MS = 30 * 1000;

export type DictationStatus = {
  enabled: boolean;
  maxSegmentSeconds: number;
  maxSegmentBytes: number;
};

export type DictationTranscribeResult = {
  text: string;
  seconds: number;
};

export type DictationRefusalCode =
  'forbidden' | 'not-found' | 'invalid' | 'too-many-requests' | 'unavailable' | 'too-large';

export class DictationApiError extends MindroomServerError {
  readonly code?: DictationRefusalCode;

  /** Milliseconds to wait before retrying, parsed from `Retry-After`. */
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, code?: DictationRefusalCode, retryAfterMs?: number) {
    super(message, status);
    this.name = 'DictationApiError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Parses `Retry-After` as delay seconds or an HTTP date into milliseconds from now. */
export const readRetryAfterMs = (value: string | null): number | undefined => {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};

const refusal = async (response: Response): Promise<DictationApiError> => {
  let message = `Dictation request failed (${response.status}).`;
  let code: DictationRefusalCode | undefined;
  try {
    const body = (await readMindroomJson(response)) as {
      error?: unknown;
      detail?: unknown;
      code?: unknown;
    };
    const text = body.error ?? body.detail;
    if (typeof text === 'string' && text.trim()) message = text.trim().slice(0, 300);
    if (typeof body.code === 'string') code = body.code as DictationRefusalCode;
  } catch (error) {
    if (isMindroomAbort(error)) throw error;
    // Non-JSON response; HTTP status suffices.
  }
  return new DictationApiError(
    message,
    response.status,
    code,
    readRetryAfterMs(response.headers.get('Retry-After'))
  );
};

/** Client for MindRoom's `/api/dictation/v1` routes via `MindroomFetch`. */
export class DictationClient {
  private readonly sessions: MindroomFetch;
  readonly rateBudget: DictationRateBudget;

  constructor(sessions: MindroomFetch) {
    this.sessions = sessions;
    this.rateBudget = getDictationRateBudget(sessions);
  }

  private async sendJson<T>(path: string, init: MindroomRequestInit): Promise<T> {
    return (await this.sendJsonAnswer<T>(path, init)).body;
  }

  private sendJsonAnswer<T>(path: string, init: MindroomRequestInit, validate?: (body: T) => void) {
    return readMindroomResponse(this.sessions, `${API_PATH}${path}`, init, async (response) => {
      if (!response.ok) throw await refusal(response);
      try {
        const body = (await readMindroomJson(response)) as T;
        validate?.(body);
        return { body, targetKey: responseTargetKeys.get(response) };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new DictationApiError('MindRoom answered with something that is not JSON.', 0);
      }
    });
  }

  status(
    roomId?: string,
    signal?: AbortSignal,
    onTarget?: (key?: string) => void
  ): Promise<DictationStatus> {
    const query = roomId ? `?room_id=${encodeURIComponent(roomId)}` : '';
    return this.sendJsonAnswer<DictationStatus>(
      `/status${query}`,
      { method: 'GET', signal, timeoutMs: 8_000 },
      (status) => {
        if (typeof status?.enabled !== 'boolean') {
          throw new DictationApiError('MindRoom returned an invalid dictation status.', 0);
        }
      }
    ).then(({ body: status, targetKey }) => {
      onTarget?.(targetKey);
      return status;
    });
  }

  transcribe(
    wav: Blob,
    opts: { prompt?: string; roomId?: string } = {},
    signal?: AbortSignal
  ): Promise<DictationTranscribeResult> {
    const query = opts.roomId ? `?room_id=${encodeURIComponent(opts.roomId)}` : '';
    const form = new FormData();
    form.append('audio', wav, 'speech.wav');
    if (opts.prompt) form.append('prompt', opts.prompt);
    return this.sendJson<DictationTranscribeResult>(`/transcribe${query}`, {
      method: 'POST',
      body: form,
      signal,
    });
  }
}

export type DictationAvailabilityReason =
  'enabled' | 'unconfigured' | 'forbidden' | 'transient' | 'no-peer';

export const shouldRetryDictationProbe = (reason?: DictationAvailabilityReason) =>
  reason === 'transient' || reason === 'no-peer';

type StatusCacheEntry = {
  expiresAt: number;
  reason?: DictationAvailabilityReason;
  transientFailures?: number;
  targetKey?: string;
  pending?: Promise<boolean>;
};

const statusCache = new WeakMap<MindroomFetch, Map<string, StatusCacheEntry>>();
const rateBudgetCache = new WeakMap<MindroomFetch, DictationRateBudget>();

/** Returns the account/server-scoped dictation rate budget shared across sessions for `sessions`. */
export const getDictationRateBudget = (sessions: MindroomFetch): DictationRateBudget => {
  let budget = rateBudgetCache.get(sessions);
  if (!budget) {
    budget = createDictationRateBudget();
    rateBudgetCache.set(sessions, budget);
  }
  return budget;
};

const getSessionCache = (sessions: MindroomFetch): Map<string, StatusCacheEntry> => {
  let map = statusCache.get(sessions);
  if (!map) {
    map = new Map();
    statusCache.set(sessions, map);
  }
  return map;
};

/** Returns a fresh cached availability answer synchronously, or undefined when uncached/expired. */
export const readCachedDictationAvailability = (
  sessions: MindroomFetch,
  roomId?: string,
  now = Date.now()
): boolean | undefined => {
  const entry = statusCache.get(sessions)?.get(roomId ?? '');
  return entry?.reason !== undefined && entry.expiresAt > now
    ? entry.reason === 'enabled'
    : undefined;
};

export const readDictationTargetKey = (sessions: MindroomFetch, roomId?: string) =>
  statusCache.get(sessions)?.get(roomId ?? '')?.targetKey;

/** Transient failures remain recorded through backoff expiry and in-flight retries. */
export const readCachedDictationReason = (
  sessions: MindroomFetch,
  roomId?: string,
  now = Date.now()
): DictationAvailabilityReason | undefined => {
  const entry = statusCache.get(sessions)?.get(roomId ?? '');
  return entry && (entry.expiresAt > now || shouldRetryDictationProbe(entry.reason))
    ? entry.reason
    : undefined;
};

/**
 * Returns the timestamp at which a cached transient status failure becomes stale and eligible for
 * retry, or undefined if no transient failure is recorded.
 */
export const readCachedDictationRetryAt = (
  sessions: MindroomFetch,
  roomId?: string
): number | undefined => {
  const entry = statusCache.get(sessions)?.get(roomId ?? '');
  return shouldRetryDictationProbe(entry?.reason) ? entry?.expiresAt : undefined;
};

/**
 * Expires a cached transient status failure immediately and resets its backoff counter while
 * preserving transient status and any in-flight probe.
 */
export const expireTransientDictationCache = (sessions: MindroomFetch, roomId?: string): void => {
  const map = statusCache.get(sessions);
  if (!map) return;
  const key = roomId ?? '';
  const entry = map.get(key);
  if (!entry || !shouldRetryDictationProbe(entry.reason)) return;
  map.set(key, { ...entry, expiresAt: 0, transientFailures: 0 });
};

/**
 * Probes `/api/dictation/v1/status` with a 5-minute TTL cache deduplicated across mounted
 * main and thread composers. `403`/`404` caches false silently; transient failures back off
 * exponentially from 30 s up to 5 minutes.
 */
export const probeDictationAvailability = (
  sessions: MindroomFetch,
  roomId?: string,
  signal?: AbortSignal,
  now = Date.now
): Promise<boolean> => {
  const key = roomId ?? '';
  const map = getSessionCache(sessions);
  const existing = map.get(key);
  const currentTime = now();

  if (existing?.reason !== undefined && existing.expiresAt > currentTime) {
    return Promise.resolve(existing.reason === 'enabled');
  }
  if (existing?.pending) {
    return untilAborted(existing.pending, signal);
  }

  const client = new DictationClient(sessions);
  let targetKey: string | undefined;
  const pending = client
    .status(roomId, undefined, (target) => {
      targetKey = target;
    })
    .then(
      (status) => {
        const value = status.enabled;
        map.set(key, {
          expiresAt: now() + DICTATION_STATUS_CACHE_TTL_MS,
          reason: value ? 'enabled' : 'unconfigured',
          targetKey,
        });
        return value;
      },
      (error: unknown) => {
        const status = error instanceof MindroomServerError ? error.status : undefined;
        if (status === 403 || status === 404) {
          map.set(key, {
            expiresAt: now() + DICTATION_STATUS_CACHE_TTL_MS,
            reason: status === 403 ? 'forbidden' : 'unconfigured',
          });
          return false;
        }
        const transientFailures = (map.get(key)?.transientFailures ?? 0) + 1;
        const ttl = Math.min(
          TRANSIENT_CACHE_TTL_MS * 2 ** (transientFailures - 1),
          DICTATION_STATUS_CACHE_TTL_MS
        );
        map.set(key, {
          expiresAt: now() + ttl,
          reason: error instanceof MatrixHttpDiscoveryError ? 'no-peer' : 'transient',
          transientFailures,
        });
        return false;
      }
    );

  map.set(key, {
    expiresAt: existing?.expiresAt ?? 0,
    reason: existing?.reason,
    transientFailures: existing?.transientFailures,
    pending,
  });
  return untilAborted(pending, signal);
};
