import { expect, it } from 'vitest';
import fixture from './__fixtures__/codexAccountUsage.json';
import { parsePersonalCodexUsage, quotaProjection } from './personalCodexUsage';

it('preserves the shared backend example, including nulls distinct from observed zero', () => {
  expect(parsePersonalCodexUsage(fixture)).toEqual(fixture);
  const report = structuredClone(fixture);
  report.accounts[0]!.reported_tokens_7d = 0;
  expect(parsePersonalCodexUsage(report)?.accounts.map((a) => a.reported_tokens_7d)).toEqual([
    0,
    null,
  ]);
});

it.each([
  { reported_tokens_7d: -1 },
  { api_equivalent_usd_7d: Infinity },
  { by_day: [{ label: '2026-02-30', tokens: 0, api_equivalent_usd: null, incomplete: true }] },
  { history: [{ ...fixture.accounts[0]!.history[0], used_percent: 101 }] },
  { limits_observed_at: 'yesterday' },
  { windows: [{ ...fixture.accounts[0]!.windows[0], used_percent: -1 }] },
])('rejects malformed accounting or quota evidence: %j', (patch) => {
  const accounts = [{ ...fixture.accounts[0], ...patch }, fixture.accounts[1]];
  expect(parsePersonalCodexUsage({ ...fixture, accounts })).toBeUndefined();
});

it('projects only from the latest comparable observations in a fresh active window', () => {
  const [account] = parsePersonalCodexUsage(fixture)!.accounts;
  const window = account!.windows[0]!;
  const now = Date.parse('2026-12-15T12:01:00Z');
  expect(quotaProjection(account!, window, now)).toBe(48);
  expect(quotaProjection(account!, window, now + 3_600_000)).toBeUndefined();
  expect(quotaProjection({ ...account!, stale: true }, window, now)).toBeUndefined();
  expect(
    quotaProjection(account!, { ...window, resets_at: '2026-12-15T15:01:00Z' }, now)
  ).toBeUndefined();
  const [earlier, , later] = account!.history;
  expect(quotaProjection({ ...account!, history: [later!] }, window, now)).toBeUndefined();
  expect(
    quotaProjection(
      { ...account!, history: [{ ...earlier!, used_percent: 24 }, later!] },
      window,
      now
    )
  ).toBeUndefined();
  expect(
    quotaProjection(
      { ...account!, history: [{ ...earlier!, resets_at: '2026-12-15T14:59:00Z' }, later!] },
      window,
      now
    )
  ).toBeUndefined();
});
