import { isRecord } from '../lib/isRecord';
import { isValidIsoDay, parseUsageWindow, type ProviderUsageWindow } from './providerUsageProtocol';

const timestamp = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(v) &&
  isValidIsoDay(v.slice(0, 10)) &&
  Number.isFinite(Date.parse(v));
const label = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const amount = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

function list<T>(raw: unknown, read: (value: unknown) => T | undefined) {
  if (!Array.isArray(raw)) return undefined;
  const out: T[] = [];
  for (const item of raw) {
    const value = read(item);
    if (value === undefined) return undefined;
    out.push(value);
  }
  return out;
}

function readRow(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const { label: name, tokens, api_equivalent_usd, incomplete } = raw;
  if (
    !(name === null || label(name)) ||
    !amount(tokens) ||
    !amount(api_equivalent_usd) ||
    typeof incomplete !== 'boolean'
  )
    return undefined;
  return { label: name, tokens, api_equivalent_usd, incomplete };
}

function readPoint(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const { id, observed_at, resets_at, used_percent } = raw;
  if (
    !label(id) ||
    !timestamp(observed_at) ||
    !(resets_at === null || timestamp(resets_at)) ||
    !amount(used_percent) ||
    used_percent === null ||
    used_percent > 100
  )
    return undefined;
  return { id, observed_at, resets_at, used_percent };
}

function readAccount(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const {
    connection,
    reported_tokens_7d,
    api_equivalent_usd_7d,
    incomplete,
    limits_observed_at,
    stale,
  } = raw;
  if (
    !(connection === null || label(connection)) ||
    !amount(reported_tokens_7d) ||
    !amount(api_equivalent_usd_7d) ||
    typeof incomplete !== 'boolean' ||
    typeof stale !== 'boolean' ||
    !(limits_observed_at === null || timestamp(limits_observed_at))
  )
    return undefined;
  const by_day = list(raw.by_day, (item) => {
    const row = readRow(item);
    return row && isValidIsoDay(row.label) ? row : undefined;
  });
  const by_model = list(raw.by_model, readRow);
  const by_agent = list(raw.by_agent, readRow);
  const windows = list(raw.windows, (item) => {
    const window = parseUsageWindow(item);
    return window && (!window.resets_at || timestamp(window.resets_at)) ? window : undefined;
  });
  const history = list(raw.history, readPoint);
  if (
    !by_day ||
    !by_model ||
    !by_agent ||
    !windows ||
    !history ||
    new Set(windows.map((w) => w.id)).size !== windows.length
  )
    return undefined;
  return {
    connection,
    reported_tokens_7d,
    api_equivalent_usd_7d,
    incomplete,
    by_day,
    by_model,
    by_agent,
    windows,
    limits_observed_at,
    stale,
    history,
  };
}

export type PersonalCodexAccount = NonNullable<ReturnType<typeof readAccount>>;

export function parsePersonalCodexUsage(raw: unknown) {
  if (
    !isRecord(raw) ||
    typeof raw.pending !== 'boolean' ||
    !(raw.as_of === null || timestamp(raw.as_of))
  )
    return undefined;
  const accounts = list(raw.accounts, readAccount);
  if (!accounts || new Set(accounts.map((a) => a.connection)).size !== accounts.length)
    return undefined;
  return { as_of: raw.as_of, pending: raw.pending, accounts };
}

export type PersonalCodexUsage = NonNullable<ReturnType<typeof parsePersonalCodexUsage>>;

export const quotaExpired = (window: ProviderUsageWindow, now: number) =>
  !!window.resets_at && Date.parse(window.resets_at) <= now;

const HOUR = 3_600_000;
// Match the passive Codex freshness window between reads. The clock never triggers a read.
const FRESHNESS = 15 * 60_000;
export function quotaProjection(
  account: PersonalCodexAccount,
  window: ProviderUsageWindow,
  now: number
) {
  if (
    account.stale ||
    !window.resets_at ||
    !window.window_duration_mins ||
    quotaExpired(window, now)
  )
    return undefined;
  const reset = Date.parse(window.resets_at);
  const duration = window.window_duration_mins * 60_000;
  const [last, previous] = account.history
    .filter(({ id }) => id === window.id)
    .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
  if (
    !last ||
    !previous ||
    last.used_percent !== window.used_percent ||
    last.used_percent >= 100 ||
    ![last, previous].every((point) => point.resets_at && Date.parse(point.resets_at) === reset)
  )
    return undefined;
  const latest = Date.parse(last.observed_at);
  const earlier = Date.parse(previous.observed_at);
  const elapsed = latest - earlier;
  const delta = last.used_percent - previous.used_percent;
  if (
    earlier < reset - duration ||
    latest > now ||
    now - latest >= Math.min(FRESHNESS, duration) ||
    elapsed <= 0 ||
    elapsed > 2 * HOUR ||
    delta <= 0
  )
    return undefined;
  return last.used_percent + (delta / elapsed) * (reset - latest);
}
