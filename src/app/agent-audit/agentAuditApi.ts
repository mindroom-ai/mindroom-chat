import { isRecord } from '../lib/isRecord';
import {
  readMindroomJson,
  readMindroomBody,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
  type MindroomFetch,
} from '../lib/mindroomHttp';
import { cancelled, isMindroomAbort, MindroomServerError } from '../lib/mindroomRequestError';
import {
  isActionCategory,
  isActionStatus,
  type AgentAction,
  type AgentActionDetail,
  type AgentActionFilters,
  type AgentActionListResponse,
} from './agentAuditTypes';

const AGENT_ACTIONS_PATH = '/api/audit/agent-actions';

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

const isValidActionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..';

const isAgentAction = (raw: unknown): raw is AgentAction =>
  isRecord(raw) &&
  isValidActionId(raw.action_id) &&
  typeof raw.timestamp === 'string' &&
  Number.isFinite(Date.parse(raw.timestamp)) &&
  typeof raw.agent_name === 'string' &&
  isNullableString(raw.room_id) &&
  isNullableString(raw.thread_id) &&
  isNullableString(raw.event_id) &&
  isNullableString(raw.requester_user_id) &&
  isActionCategory(raw.category) &&
  isNullableString(raw.tool_name) &&
  isActionStatus(raw.status) &&
  typeof raw.summary === 'string' &&
  isNullableString(raw.redacted_args_preview) &&
  typeof raw.source_kind === 'string';

export const isAgentActionListResponse = (raw: unknown): raw is AgentActionListResponse =>
  isRecord(raw) &&
  Array.isArray(raw.items) &&
  raw.items.every(isAgentAction) &&
  isNullableString(raw.next_cursor) &&
  typeof raw.has_more === 'boolean';

export const isAgentActionDetail = (raw: unknown): raw is AgentActionDetail =>
  isRecord(raw) &&
  isNullableString(raw.redacted_result_preview) &&
  isNullableString(raw.redacted_error_preview) &&
  (raw.duration_ms === null ||
    (typeof raw.duration_ms === 'number' && Number.isFinite(raw.duration_ms))) &&
  isRecord(raw.metadata) &&
  isAgentAction(raw);

const trimmed = (value: string | undefined, maxLength?: number) => {
  const text = value?.trim();
  if (!text) return undefined;
  if (maxLength === undefined || text.length <= maxLength) return text;
  return Array.from(text).slice(0, maxLength).join('').trimEnd();
};

export type AuditFilterErrorCode = 'invalidDate' | 'reversedDates';

export class AuditFilterError extends RangeError {
  constructor(readonly code: AuditFilterErrorCode) {
    super(code);
  }
}

const utcDate = (value?: string): string | undefined => {
  if (!value?.trim()) return undefined;
  const date = new Date(value.trim());
  if (!Number.isFinite(date.getTime())) throw new AuditFilterError('invalidDate');
  return date.toISOString();
};

export const normalizeAgentActionFilters = (filters: AgentActionFilters): AgentActionFilters => {
  const since = utcDate(filters.since);
  const until = utcDate(filters.until);
  if (since && until && Date.parse(since) > Date.parse(until))
    throw new AuditFilterError('reversedDates');
  return {
    room_id: trimmed(filters.room_id, 1024),
    agent_name: trimmed(filters.agent_name, 128),
    category: filters.category,
    status: filters.status,
    since,
    until,
    q: trimmed(filters.q, 128),
    limit:
      filters.limit !== undefined && Number.isFinite(filters.limit)
        ? Math.max(1, Math.min(100, Math.trunc(filters.limit)))
        : 50,
  };
};

export const buildAgentActionsPath = (filters: AgentActionFilters, cursor?: string): string => {
  const query = new URLSearchParams();
  Object.entries(normalizeAgentActionFilters(filters)).forEach(([key, value]) => {
    if (value !== undefined) query.set(key, String(value));
  });
  const next = trimmed(cursor);
  if (next) query.set('cursor', next);
  return `${AGENT_ACTIONS_PATH}?${query}`;
};

type FailureKind =
  | 'unsupported'
  | 'not_found'
  | 'forbidden'
  | 'unavailable'
  | 'bad_cursor'
  | 'invalid_query'
  | 'invalid_response'
  | 'network';

const failureKeys = {
  unsupported: 'featureUi.agentAudit.unsupported',
  not_found: 'featureUi.agentAudit.notFound',
  forbidden: 'featureUi.agentAudit.forbidden',
  unavailable: 'featureUi.agentAudit.unavailable',
  bad_cursor: 'featureUi.agentAudit.badCursor',
  invalid_query: 'featureUi.agentAudit.invalidQuery',
  invalid_response: 'featureUi.agentAudit.invalidResponse',
  network: 'featureUi.agentAudit.network',
} as const satisfies Record<FailureKind, string>;

type AuditFailure = {
  ok: false;
  kind: FailureKind;
  source: 'endpoint' | 'transport' | 'client';
  status: number;
  filterError?: AuditFilterErrorCode;
};

export type AgentAuditResult<T> = { ok: true; data: T } | AuditFailure;

type AuditEndpoint = 'list' | 'detail';

const endpointFailureKind = (status: number, endpoint: AuditEndpoint): FailureKind => {
  switch (status) {
    case 400:
      return 'bad_cursor';
    case 403:
      return 'forbidden';
    case 404:
      return endpoint === 'list' ? 'unsupported' : 'not_found';
    case 422:
      return 'invalid_query';
    case 503:
      return 'unavailable';
    default:
      return 'network';
  }
};

// Older servers reject expired, and MindRoom's validation handler strips the rejected input.
const isLegacyExpiredRefusal = (raw: unknown): boolean =>
  isRecord(raw) &&
  Array.isArray(raw.detail) &&
  raw.detail.length > 0 &&
  raw.detail.every(
    (error: unknown) =>
      isRecord(error) &&
      error.type === 'literal_error' &&
      (error.input === undefined || error.input === 'expired') &&
      Array.isArray(error.loc) &&
      error.loc.length === 2 &&
      error.loc[0] === 'query' &&
      error.loc[1] === 'status'
  );

const readAuditJson = (response: Response) =>
  readMindroomJson(response).catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });

const fetchAudit = async <T>(
  transport: MindroomFetch,
  path: string,
  endpoint: AuditEndpoint,
  guard: (value: unknown) => value is T,
  signal?: AbortSignal,
  legacyExpiredPage?: T
): Promise<AgentAuditResult<T>> => {
  let observedRefusalStatus: number | undefined;
  try {
    if (signal?.aborted) throw cancelled();
    return await readMindroomResponse<AgentAuditResult<T>>(
      transport,
      path,
      { ...STATUS_READ_TIMEOUTS, signal, redirect: 'error' },
      async (response) => {
        // Endpoint refusals are data, not transport failures or evidence that direct HTTP is down.
        if (!response.ok) {
          observedRefusalStatus = response.status;
          const kind = endpointFailureKind(response.status, endpoint);
          if (response.status === 422 && legacyExpiredPage !== undefined) {
            if (isLegacyExpiredRefusal(await readAuditJson(response))) {
              return { ok: true, data: legacyExpiredPage };
            }
          } else await readMindroomBody(response);
          return { ok: false, kind, source: 'endpoint', status: response.status };
        }
        const raw = await readAuditJson(response);
        return guard(raw)
          ? { ok: true, data: raw }
          : {
              ok: false,
              kind: 'invalid_response',
              source: 'endpoint',
              status: response.status,
            };
      }
    );
  } catch (error) {
    if (isMindroomAbort(error)) throw error;
    if (signal?.aborted) throw cancelled();
    if (observedRefusalStatus !== undefined) {
      const kind = endpointFailureKind(observedRefusalStatus, endpoint);
      return {
        ok: false,
        kind,
        source: 'endpoint',
        status: observedRefusalStatus,
      };
    }
    const status = error instanceof MindroomServerError ? error.status : 0;
    return {
      ok: false,
      source: 'transport',
      kind: status === 404 ? 'unsupported' : status === 403 ? 'forbidden' : 'network',
      status,
    };
  }
};

export const fetchAgentActions = async (
  transport: MindroomFetch,
  filters: AgentActionFilters,
  cursor?: string,
  signal?: AbortSignal
): Promise<AgentAuditResult<AgentActionListResponse>> => {
  let path: string;
  try {
    path = buildAgentActionsPath(filters, cursor);
  } catch (error) {
    if (!(error instanceof AuditFilterError)) throw error;
    return {
      ok: false,
      kind: 'invalid_query',
      source: 'client',
      status: 422,
      filterError: error.code,
    };
  }
  return fetchAudit(
    transport,
    path,
    'list',
    isAgentActionListResponse,
    signal,
    filters.status === 'expired' ? { items: [], next_cursor: null, has_more: false } : undefined
  );
};

export const fetchAgentActionDetail = async (
  transport: MindroomFetch,
  actionId: string,
  signal?: AbortSignal
): Promise<AgentAuditResult<AgentActionDetail>> => {
  if (!isValidActionId(actionId)) {
    return {
      ok: false,
      kind: 'invalid_query',
      source: 'client',
      status: 422,
    };
  }
  return fetchAudit(
    transport,
    `${AGENT_ACTIONS_PATH}/${encodeURIComponent(actionId)}`,
    'detail',
    isAgentActionDetail,
    signal
  );
};

export class AgentAuditError extends Error {
  constructor(readonly failure: AuditFailure) {
    super(failure.kind);
    this.name = 'AgentAuditError';
  }
}

export const unwrapAgentAuditResult = <T>(result: AgentAuditResult<T>): T => {
  if (!result.ok) throw new AgentAuditError(result);
  return result.data;
};

export const agentAuditErrorKey = (error: Error) => {
  if (!(error instanceof AgentAuditError)) return failureKeys.network;
  const { kind, source, filterError } = error.failure;
  if (source === 'transport' && (kind === 'unsupported' || kind === 'forbidden'))
    return 'featureUi.agentAudit.signInUnavailable';
  return filterError ? (`featureUi.agentAudit.${filterError}` as const) : failureKeys[kind];
};
