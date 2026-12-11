import { MindroomServerError, untilAborted } from '../../computer/clientSessions';
import {
  pinnedMatrixTarget,
  readMindroomJson,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
  responseTargetKeys,
  type MindroomFetch,
} from '../../lib/mindroomHttp';

const API = '/api/composer/v1';
export const STATUS_TTL = 5 * 60_000;
export const TRANSIENT_STATUS_TTL = 5_000;

export type ComposerAiStatus = {
  enabled: boolean;
  model: string | null;
  max_text_chars: number;
  max_instruction_chars: number;
  /** The authenticated backend whose status enabled the edit, not a wire field. */
  targetKey?: string;
};

export type Rewrite = {
  target_text: string;
  context_before?: string;
  context_after?: string;
  room_id?: string;
} & ({ mode: 'fix' } | { mode: 'prompt'; instruction: string });

export const rewrite = async (
  sessions: MindroomFetch,
  request: Rewrite,
  signal: AbortSignal,
  targetKey?: string
) => {
  signal.throwIfAborted();
  return readMindroomResponse(
    sessions,
    `${API}/rewrite`,
    {
      method: 'POST',
      ...(pinnedMatrixTarget(targetKey) ? { targetKey } : {}),
      idempotent: true,
      timeoutMs: 70_000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal,
    },
    async (response) => {
      if (!response.ok) throw new MindroomServerError('AI edit request failed.', response.status);
      const result = (await readMindroomJson(response)) as { text: string; model: string };
      if (typeof result?.text !== 'string' || typeof result.model !== 'string') {
        throw new Error('Invalid AI edit response.');
      }
      return result;
    }
  );
};

// null means disabled/unsupported; undefined means retry while the room is still open.
type StatusProbe = ComposerAiStatus | null | undefined;
type Cached = { expires: number; value: StatusProbe };
type StatusCache = Map<string | undefined, Promise<StatusProbe> | Cached>;
const statuses = new WeakMap<MindroomFetch, StatusCache>();

export const invalidateComposerAiStatus = (sessions: MindroomFetch, roomId: string | undefined) => {
  statuses.get(sessions)?.delete(roomId);
};

const statusUnavailable = (status: number) => status === 403 || status === 404;

const fetchStatus = async (
  sessions: MindroomFetch,
  roomId: string | undefined
): Promise<StatusProbe> => {
  try {
    return await readMindroomResponse(
      sessions,
      `${API}/status${roomId ? `?room_id=${encodeURIComponent(roomId)}` : ''}`,
      { method: 'GET', ...STATUS_READ_TIMEOUTS },
      async (response) => {
        if (!response.ok) return statusUnavailable(response.status) ? null : undefined;
        const status = (await readMindroomJson(response)) as ComposerAiStatus;
        if (
          status?.enabled === true &&
          Number.isInteger(status.max_text_chars) &&
          status.max_text_chars > 0 &&
          Number.isInteger(status.max_instruction_chars) &&
          status.max_instruction_chars > 0
        )
          return { ...status, targetKey: responseTargetKeys.get(response) };
        return null;
      }
    );
  } catch (error) {
    return error instanceof MindroomServerError && statusUnavailable(error.status)
      ? null
      : undefined;
  }
};

export const probeComposerAiStatus = async (
  sessions: MindroomFetch,
  roomId: string | undefined,
  signal: AbortSignal
): Promise<StatusProbe> => {
  signal.throwIfAborted();
  const cache: StatusCache = statuses.get(sessions) ?? new Map();
  statuses.set(sessions, cache);
  const entry = cache.get(roomId);
  if (entry instanceof Promise) return untilAborted(entry, signal);
  if (entry && entry.expires > Date.now()) return entry.value;

  // The probe is shared; cancellation only stops an individual caller from waiting.
  const pending = fetchStatus(sessions, roomId).then((value) => {
    if (cache.get(roomId) === pending) {
      cache.set(roomId, {
        value,
        expires: Date.now() + (value === undefined ? TRANSIENT_STATUS_TTL : STATUS_TTL),
      });
    }
    return value;
  });
  cache.set(roomId, pending);
  return untilAborted(pending, signal);
};
