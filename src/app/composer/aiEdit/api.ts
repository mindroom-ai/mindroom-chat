import {
  MindroomServerError,
  untilAborted,
  type ClientSessions,
} from '../../computer/clientSessions';

const API = '/api/composer/v1';
export const STATUS_TTL = 5 * 60_000;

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
  promise: Promise<ComposerAiStatus | null>;
};
type Cached = { expires: number; value: ComposerAiStatus | null };
const statuses = new WeakMap<ClientSessions, Map<string, Pending | Cached>>();

export const probeComposerAiStatus = async (
  sessions: ClientSessions,
  roomId: string,
  signal: AbortSignal
): Promise<ComposerAiStatus | null> => {
  signal.throwIfAborted();
  const cache = statuses.get(sessions) ?? new Map<string, Pending | Cached>();
  statuses.set(sessions, cache);
  const entry = cache.get(roomId);
  if (entry && 'expires' in entry && entry.expires > Date.now()) return entry.value;
  let pending = entry && 'promise' in entry ? entry : undefined;
  if (!pending) {
    const controller = new AbortController();
    const promise = (async () => {
      let value: ComposerAiStatus | null = null;
      let ttl = STATUS_TTL;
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
        } else if (response.status !== 404 && response.status !== 403) ttl = 30_000;
      } catch {
        ttl = 30_000;
      }
      if (!controller.signal.aborted) cache.set(roomId, { value, expires: Date.now() + ttl });
      return value;
    })();
    pending = { controller, users: 0, promise };
    cache.set(roomId, pending);
  }
  pending.users += 1;
  try {
    return await untilAborted(pending.promise, signal);
  } finally {
    pending.users -= 1;
    if (pending.users === 0 && cache.get(roomId) === pending) {
      cache.delete(roomId);
      pending.controller.abort();
    }
  }
};
