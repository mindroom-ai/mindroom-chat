import {
  pinnedMatrixTarget,
  readMindroomJson,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
  responseTargetKeys,
  type MindroomFetch,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import { MindroomServerError } from '../lib/mindroomRequestError';

const MUTATION_TIMEOUT_MS = 30_000;
const MAX_TIMESTAMP_MS = 8.64e15;

const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const asTrimmed = (v: unknown): string | null => asStr(v)?.trim() || null;
const asTimestamp = (v: unknown): number | null =>
  typeof v === 'number' && Math.abs(v) <= MAX_TIMESTAMP_MS ? v : null;
const asNonNegativeInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

const parseScriptCheck = (raw: unknown) => {
  if (!isRecord(raw)) return null;
  const executingAgent = asTrimmed(raw.executing_agent);
  const interval = raw.poll_interval_seconds;
  if (
    !executingAgent ||
    typeof interval !== 'number' ||
    !Number.isFinite(interval) ||
    interval <= 0
  )
    return null;
  return {
    executingAgent,
    pollIntervalSeconds: interval,
    lastRunAt: asTimestamp(raw.last_run_at),
    consecutiveErrors: asNonNegativeInt(raw.consecutive_errors),
    autoWakeCount: asNonNegativeInt(raw.auto_wake_count),
    lastErrorCode: asTrimmed(raw.last_error_code),
    lastErrorMessage: asTrimmed(raw.last_error_message),
  };
};

const triggersPath = (roomId: string, triggerId?: string): string =>
  `/api/rooms/${encodeURIComponent(roomId)}/triggers${
    triggerId ? `/${encodeURIComponent(triggerId)}` : ''
  }`;

/** Parses a backend TriggerRow, ignoring unknown fields but retaining unknown kind/thread_mode values. */
const parseTriggerRow = (raw: unknown) => {
  if (
    !isRecord(raw) ||
    typeof raw.trigger_id !== 'string' ||
    !raw.trigger_id.trim() ||
    typeof raw.kind !== 'string' ||
    !raw.kind.trim() ||
    typeof raw.relation !== 'string' ||
    typeof raw.description !== 'string' ||
    typeof raw.owner_user_id !== 'string' ||
    typeof raw.enabled !== 'boolean' ||
    typeof raw.can_manage !== 'boolean'
  ) {
    return null;
  }
  return {
    triggerId: raw.trigger_id,
    kind: raw.kind,
    relation: raw.relation,
    description: raw.description,
    prompt: asStr(raw.prompt),
    agent: asTrimmed(raw.agent),
    reopenOnFire: raw.reopen_on_fire === true,
    silent: raw.silent === true,
    draftOnly: raw.draft_only === true,
    once: raw.once === true,
    sourceId: asTrimmed(raw.source_id),
    scriptCheck: parseScriptCheck(raw.script_check),
    targetRoomId: asTrimmed(raw.target_room_id),
    targetThreadId: asStr(raw.target_thread_id),
    threadMode: asStr(raw.thread_mode),
    enabled: raw.enabled,
    disabledReason: asTrimmed(raw.disabled_reason),
    pausedReason: asTrimmed(raw.paused_reason),
    expiresAt: asTimestamp(raw.expires_at),
    lastFiredAt: asTimestamp(raw.last_fired_at),
    ownerUserId: raw.owner_user_id,
    canManage: raw.can_manage,
  };
};

export type RoomTrigger = NonNullable<ReturnType<typeof parseTriggerRow>>;

const parseTriggerRows = (rows: unknown[]): RoomTrigger[] =>
  rows.map(parseTriggerRow).filter((row) => row !== null);

/** Parses `{ triggers: [...] }`; returns `null` if the envelope is malformed. */
export const parseRoomTriggersResponse = (raw: unknown): RoomTrigger[] | null =>
  isRecord(raw) && Array.isArray(raw.triggers) ? parseTriggerRows(raw.triggers) : null;

export type RoomTriggerResult = { rows: readonly RoomTrigger[]; targetKey?: string };

/** Returns `null` on non-OK HTTP or malformed envelope; throws on network/timeout/abort. */
export const fetchRoomTriggers = (
  transport: MindroomFetch,
  roomId: string,
  signal?: AbortSignal,
  route?: Pick<MindroomRequestInit, 'carrier' | 'background'>
): Promise<RoomTriggerResult | null> =>
  readMindroomResponse(
    transport,
    triggersPath(roomId),
    { ...route, signal, ...STATUS_READ_TIMEOUTS, redirect: 'error' },
    async (res) => {
      const rows = res.ok ? parseRoomTriggersResponse(await readMindroomJson(res)) : null;
      return rows && { rows, targetKey: responseTargetKeys.get(res) };
    }
  );

export type ClientTriggerRooms = Readonly<Record<string, readonly RoomTrigger[] | undefined>>;

type ClientTriggersRoute = Pick<
  MindroomRequestInit,
  'carrier' | 'background' | 'targetKey' | 'skipDirectWhenDown'
>;

/** Older servers reply with 404; other HTTP/envelope failures are not evidence of missing support. */
const readClientTriggerRooms = async (
  res: Response
): Promise<ClientTriggerRooms | 'unsupported' | null> => {
  if (res.status === 404) return 'unsupported';
  if (!res.ok) return null;
  const raw = await readMindroomJson(res);
  if (!isRecord(raw) || !isRecord(raw.rooms)) return null;
  return Object.fromEntries(
    Object.entries(raw.rooms).flatMap(([roomId, rows]) =>
      Array.isArray(rows) ? [[roomId, parseTriggerRows(rows)]] : []
    )
  );
};

export const fetchClientTriggers = (
  transport: MindroomFetch,
  signal: AbortSignal,
  route?: ClientTriggersRoute
) =>
  readMindroomResponse(
    transport,
    '/api/client/triggers',
    { ...route, signal, ...STATUS_READ_TIMEOUTS, redirect: 'error' },
    readClientTriggerRooms
  );

export type MatrixClientTriggers = { rooms: ClientTriggerRooms; agentUserId: string };

export const fetchMatrixClientTriggers = (
  transport: MindroomFetch,
  signal: AbortSignal,
  targetKey?: string
): Promise<MatrixClientTriggers | 'unsupported' | null> =>
  readMindroomResponse(
    transport,
    '/api/client/triggers',
    {
      signal,
      carrier: 'matrix',
      background: true,
      targetKey,
      ...STATUS_READ_TIMEOUTS,
      redirect: 'error',
    },
    async (res) => {
      if (res.status === 429 || res.status === 503)
        throw new MindroomServerError(`Request failed (${res.status}).`, res.status);
      const agentUserId = pinnedMatrixTarget(responseTargetKeys.get(res))?.agentUserId;
      if (!agentUserId) return null;
      const rooms = await readClientTriggerRooms(res);
      return rooms && rooms !== 'unsupported' ? { rooms, agentUserId } : rooms;
    }
  );

const mutateTrigger = (
  transport: MindroomFetch,
  roomId: string,
  triggerId: string,
  init: MindroomRequestInit
): Promise<void> =>
  readMindroomResponse(
    transport,
    triggersPath(roomId, triggerId),
    { ...init, timeoutMs: MUTATION_TIMEOUT_MS, redirect: 'error' },
    (res) => {
      if (!res.ok) throw new MindroomServerError(`Request failed (${res.status}).`, res.status);
    }
  );

export const setRoomTriggerEnabled = (
  transport: MindroomFetch,
  roomId: string,
  triggerId: string,
  enabled: boolean,
  targetKey?: string
): Promise<void> =>
  mutateTrigger(transport, roomId, triggerId, {
    method: 'PATCH',
    targetKey,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });

export const deleteRoomTrigger = (
  transport: MindroomFetch,
  roomId: string,
  triggerId: string,
  targetKey?: string
): Promise<void> => mutateTrigger(transport, roomId, triggerId, { method: 'DELETE', targetKey });
