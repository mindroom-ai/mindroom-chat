import {
  MindroomServerError,
  untilAborted,
  type ClientSessions,
} from '../../computer/clientSessions';
import { combineAbortSignals } from './combineAbortSignals';

const API = '/api/composer/v1';
export const STATUS_TTL = 5 * 60_000;
export const TRANSIENT_STATUS_TTL = 5_000;

export type ComposerAiStatus = {
  enabled: boolean;
  model: string | null;
  max_text_chars: number;
  max_instruction_chars: number;
};

export type Rewrite = {
  target_text: string;
  context_before?: string;
  context_after?: string;
  room_id?: string;
} & ({ mode: 'fix' } | { mode: 'prompt'; instruction: string });

export const rewrite = async (sessions: ClientSessions, request: Rewrite, signal: AbortSignal) => {
  signal.throwIfAborted();
  const response = await sessions.send(`${API}/rewrite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) throw new MindroomServerError('AI edit request failed.', response.status);
  const result = (await response.json()) as { text: string; model: string };
  if (typeof result?.text !== 'string' || typeof result.model !== 'string') {
    throw new Error('Invalid AI edit response.');
  }
  return result;
};

type Pending = {
  controller: AbortController;
  users: number;
  promise: Promise<StatusProbe>;
};
// null means disabled/unsupported; undefined means retry while the room is still open.
type StatusProbe = ComposerAiStatus | null | undefined;
type Cached = { expires: number; value: StatusProbe };
const statuses = new WeakMap<ClientSessions, Map<string | undefined, Pending | Cached>>();

// A missing rewrite route overrides even a healthy-looking status endpoint for this server.
const missingByServer = new WeakMap<
  ClientSessions,
  { until: number; listeners: Set<() => void> }
>();
const missingState = (sessions: ClientSessions) => {
  let state = missingByServer.get(sessions);
  if (!state) {
    state = { until: 0, listeners: new Set() };
    missingByServer.set(sessions, state);
  }
  return state;
};

export const readComposerAiMissingUntil = (sessions: ClientSessions) =>
  missingByServer.get(sessions)?.until ?? 0;

export const watchComposerAiMissing = (sessions: ClientSessions, notify: () => void) => {
  const { listeners } = missingState(sessions);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

export const markComposerAiMissing = (sessions: ClientSessions) => {
  const state = missingState(sessions);
  state.until = Date.now() + STATUS_TTL;
  const cache = statuses.get(sessions);
  statuses.delete(sessions);
  cache?.forEach((entry) => {
    if ('controller' in entry) entry.controller.abort();
  });
  state.listeners.forEach((notify) => notify());
};

export const invalidateComposerAiStatus = (
  sessions: ClientSessions,
  roomId: string | undefined
) => {
  const cache = statuses.get(sessions);
  const entry = cache?.get(roomId);
  cache?.delete(roomId);
  if (entry && 'controller' in entry) entry.controller.abort();
};

export const readComposerAiStatusExpiry = (
  sessions: ClientSessions,
  roomId: string | undefined
) => {
  const entry = statuses.get(sessions)?.get(roomId);
  return entry && 'expires' in entry ? entry.expires : undefined;
};

const statusUnavailable = (status: number) => status === 403 || status === 404;

export const probeComposerAiStatus = async (
  sessions: ClientSessions,
  roomId: string | undefined,
  signal: AbortSignal
): Promise<StatusProbe> => {
  signal.throwIfAborted();
  if (readComposerAiMissingUntil(sessions) > Date.now()) return null;
  const cache = statuses.get(sessions) ?? new Map<string | undefined, Pending | Cached>();
  statuses.set(sessions, cache);
  const entry = cache.get(roomId);
  if (entry && 'expires' in entry && entry.expires > Date.now()) return entry.value;
  let pending = entry && 'promise' in entry ? entry : undefined;
  if (!pending) {
    const controller = new AbortController();
    const promise = (async () => {
      let value: StatusProbe = null;
      try {
        const response = await sessions.send(
          `${API}/status${roomId ? `?room_id=${encodeURIComponent(roomId)}` : ''}`,
          {
            method: 'GET',
            signal: controller.signal,
          }
        );
        if (response.ok) {
          const status = (await response.json()) as ComposerAiStatus;
          if (
            status?.enabled === true &&
            Number.isInteger(status.max_text_chars) &&
            status.max_text_chars > 0 &&
            Number.isInteger(status.max_instruction_chars) &&
            status.max_instruction_chars > 0
          )
            value = status;
        } else if (!statusUnavailable(response.status)) value = undefined;
      } catch (error) {
        if (!(error instanceof MindroomServerError && statusUnavailable(error.status)))
          value = undefined;
      }
      if (!controller.signal.aborted) {
        cache.set(roomId, {
          value,
          expires: Date.now() + (value === undefined ? TRANSIENT_STATUS_TTL : STATUS_TTL),
        });
      }
      return value;
    })();
    pending = { controller, users: 0, promise };
    cache.set(roomId, pending);
  }
  pending.users += 1;
  const lifetime = combineAbortSignals(signal, pending.controller.signal);
  try {
    return await untilAborted(pending.promise, lifetime.signal);
  } finally {
    lifetime.cleanup();
    pending.users -= 1;
    if (pending.users === 0 && cache.get(roomId) === pending) {
      cache.delete(roomId);
      pending.controller.abort();
    }
  }
};
