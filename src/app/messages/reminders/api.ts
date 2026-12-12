import type { MindroomTransport } from '../../computer/mindroomTransport';
import { isRecord } from '../../lib/isRecord';
import {
  readMindroomBody,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
  type MindroomCarrierKind,
} from '../../lib/mindroomHttp';
import { isMindroomAbort, MindroomServerError } from '../../lib/mindroomRequestError';

export const REMINDER_STATUSES = ['pending', 'delivered', 'cancelled', 'failed'] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export type ReminderPublic = {
  reminder_id: string;
  room_id: string;
  event_id: string;
  thread_root_id: string | null;
  due_at: string;
  note: string | null;
  status: ReminderStatus;
};

export type ReminderListResponse = { items: ReminderPublic[]; next_cursor: string | null };
export type ReminderReference = Pick<ReminderPublic, 'room_id' | 'event_id'> & {
  thread_root_id?: string;
};
export type ReminderCreate = ReminderReference & { due_at: string; note?: string };
export type ReminderPatch = Partial<Pick<ReminderPublic, 'due_at' | 'note'>>;

export type ReminderErrorKind =
  | 'unsupported'
  | 'not_found'
  | 'forbidden'
  | 'quota'
  | 'conflict'
  | 'invalid'
  | 'unavailable'
  | 'network'
  | 'outcome_unknown'
  | 'cancelled';

export class ReminderApiError extends Error {
  constructor(readonly kind: ReminderErrorKind) {
    super(kind);
    this.name = 'ReminderApiError';
  }
}

const validId = (value: unknown, sigil: '!' | '$'): value is string =>
  typeof value === 'string' &&
  value.startsWith(sigil) &&
  value.length > 1 &&
  value.length <= 255 &&
  !/[^!-~]/.test(value);
const validTime = (value: unknown): value is string => {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:[0-5]\d)$/.test(
      value
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  // Date.parse accepts rollover for days such as February 30.
  const day = value.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(day);
};

export function parseReminder(value: unknown): ReminderPublic {
  if (!isRecord(value)) throw new ReminderApiError('unavailable');
  const { reminder_id, room_id, event_id, thread_root_id, due_at, note, status } = value;
  const publicStatus = REMINDER_STATUSES.find((candidate) => candidate === status);
  if (
    typeof reminder_id !== 'string' ||
    !reminder_id ||
    /[^\w-]/.test(reminder_id) ||
    !validId(room_id, '!') ||
    !validId(event_id, '$') ||
    !(thread_root_id === null || validId(thread_root_id, '$')) ||
    !validTime(due_at) ||
    !(note === null || (typeof note === 'string' && Array.from(note).length <= 500)) ||
    !publicStatus
  )
    throw new ReminderApiError('unavailable');
  return { reminder_id, room_id, event_id, thread_root_id, due_at, note, status: publicStatus };
}

export function parseReminderList(value: unknown): ReminderListResponse {
  if (!isRecord(value)) throw new ReminderApiError('unavailable');
  const { items, next_cursor } = value;
  if (
    !Array.isArray(items) ||
    !(next_cursor === null || (typeof next_cursor === 'string' && next_cursor.length))
  )
    throw new ReminderApiError('unavailable');
  return { items: items.map(parseReminder), next_cursor };
}

const PATH = '/api/reminders';
type Endpoint = 'probe' | 'list' | 'create' | 'update' | 'cancel';
const methods = { probe: 'GET', list: 'GET', create: 'POST', update: 'PATCH', cancel: 'DELETE' };

function statusKind(endpoint: Endpoint, status: number): ReminderErrorKind {
  if (endpoint === 'probe' && (status === 404 || status === 405)) return 'unsupported';
  const write = endpoint === 'create' || endpoint === 'update' || endpoint === 'cancel';
  if (status === 404 && write) return 'not_found';
  if (status === 403) return 'forbidden';
  if (status === 409 && write) return endpoint === 'create' ? 'quota' : 'conflict';
  if (status === 422) return 'invalid';
  return status === 0 ? 'network' : 'unavailable';
}

async function request(
  route: MindroomTransport,
  endpoint: Endpoint,
  path: string,
  signal?: AbortSignal,
  body?: object,
  carrier?: MindroomCarrierKind
): Promise<unknown> {
  const method = methods[endpoint];
  const idempotent = method === 'GET' || method === 'DELETE';
  const { status, ok, text } = await readMindroomResponse(
    route,
    path,
    {
      ...STATUS_READ_TIMEOUTS,
      method,
      idempotent,
      signal,
      ...(carrier && { carrier }),
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    },
    async (response) => ({
      status: response.status,
      ok: response.ok,
      text:
        response.ok && endpoint !== 'probe' && endpoint !== 'cancel'
          ? await readMindroomBody(response)
          : undefined,
    })
  ).catch((error: unknown) => {
    if (error instanceof MindroomServerError && error.outcomeUnknown)
      throw new ReminderApiError('outcome_unknown');
    if (signal?.aborted || isMindroomAbort(error)) throw new ReminderApiError('cancelled');
    if (!(error instanceof MindroomServerError)) throw new ReminderApiError('network');
    // Matrix HTTP rejects a stale epoch before the request reaches the reminders endpoint.
    if (isRecord(error.body) && error.body.code === 'epoch_mismatch')
      throw new ReminderApiError('unavailable');
    throw new ReminderApiError(statusKind(endpoint, error.status));
  });
  if (!ok) throw new ReminderApiError(statusKind(endpoint, status));
  if (endpoint === 'probe' && status === 200) return undefined;
  if (endpoint === 'cancel' && status === 204) return undefined;
  if (text) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // A successful HTTP response still has to match the wire contract.
    }
  }
  throw new ReminderApiError('unavailable');
}

export async function probeReminders(
  route: MindroomTransport,
  signal?: AbortSignal,
  carrier?: MindroomCarrierKind
) {
  try {
    await request(route, 'probe', `${PATH}?limit=1`, signal, undefined, carrier);
    return 'available' as const;
  } catch (error) {
    if (
      error instanceof ReminderApiError &&
      (error.kind === 'unsupported' || error.kind === 'forbidden')
    )
      return 'unsupported' as const;
    throw error;
  }
}

export async function listReminders(
  route: MindroomTransport,
  status: ReminderStatus,
  limit: number,
  cursor?: string,
  signal?: AbortSignal
) {
  const params = new URLSearchParams({ status, limit: String(limit) });
  if (cursor !== undefined) params.set('cursor', cursor);
  return parseReminderList(await request(route, 'list', `${PATH}?${params}`, signal));
}

export async function createReminder(
  route: MindroomTransport,
  input: ReminderCreate,
  signal?: AbortSignal
) {
  const { room_id, event_id, thread_root_id, due_at, note } = input;
  return parseReminder(
    await request(route, 'create', PATH, signal, {
      room_id,
      event_id,
      thread_root_id,
      due_at,
      note,
    })
  );
}

export function reminderPatch(original: ReminderPublic, changes: ReminderPatch): ReminderPatch {
  const patch: ReminderPatch = {};
  if (changes.due_at !== undefined && Date.parse(changes.due_at) !== Date.parse(original.due_at))
    patch.due_at = changes.due_at;
  if (changes.note !== undefined && changes.note !== original.note) patch.note = changes.note;
  return patch;
}

export async function updateReminder(
  route: MindroomTransport,
  original: ReminderPublic,
  changes: ReminderPatch,
  signal?: AbortSignal
) {
  const patch = reminderPatch(original, changes);
  if (
    (!patch.due_at && patch.note === undefined) ||
    (patch.due_at !== undefined && !validTime(patch.due_at))
  )
    throw new ReminderApiError('invalid');
  return parseReminder(
    await request(
      route,
      'update',
      `${PATH}/${encodeURIComponent(original.reminder_id)}`,
      signal,
      patch
    )
  );
}

export async function cancelReminder(route: MindroomTransport, id: string, signal?: AbortSignal) {
  await request(route, 'cancel', `${PATH}/${encodeURIComponent(id)}`, signal);
}
