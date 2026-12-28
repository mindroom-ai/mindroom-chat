// @vitest-environment jsdom

import React, { act } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import '../ui/__tests__/kitSetup';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import contractFixture from './__fixtures__/providerUsageContract.json';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { RoutedDestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import type { ProviderUsageSnapshot } from './providerUsageProtocol';
import { accountChartColor, formatWholePercent, singleAccountForModels } from './QuotaBar';
import {
  buildUsageCalendar7d,
  computeSpendTrend3d,
  formatShortUsd,
  formatSignedPercent,
  formatUsd,
} from './usageCalendar';
import type { UseProviderUsageResult } from './useProviderUsage';
import { UsagePage } from './UsagePage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  usage: {} as UseProviderUsageResult,
}));

vi.mock('./useProviderUsage', () => ({
  useProviderUsage: () => mocks.usage,
}));

vi.mock('../i18n/useAppLanguageCode', () => ({
  useAppLanguageCode: () => 'en',
}));

vi.mock('../i18n/useRelativeTime', () => ({
  useRelativeTime: (ts: number | undefined) => (ts === undefined ? '' : 'just now'),
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

vi.mock('../ui/page/Page', () => ({
  Page: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) => (
    <div {...rest}>{children}</div>
  ),
  PageHeader: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
  PageContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../ui/page/PageScroll', () => ({
  PageScroll: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

const cloneFixture = (): ProviderUsageSnapshot =>
  JSON.parse(JSON.stringify(contractFixture)) as ProviderUsageSnapshot;

const makeMinimalV1 = (): ProviderUsageSnapshot => {
  const snapshot = cloneFixture();
  delete snapshot.token_mix_7d;
  delete snapshot.cache_savings_usd_7d;
  delete snapshot.top_models_7d;
  delete snapshot.top_agents_7d;
  for (const account of snapshot.accounts) {
    delete account.token_mix_7d;
    account.cost_usd_7d = null;
  }
  for (const day of snapshot.daily_7d) {
    delete day.cost_by_account;
    delete day.unattributed_cost_usd;
  }
  return snapshot;
};

const makeUsageState = (patch: Partial<UseProviderUsageResult> = {}): UseProviderUsageResult => {
  const snapshot = 'snapshot' in patch ? patch.snapshot : cloneFixture();
  return {
    status: snapshot ? 'ready' : 'unavailable',
    available: !!snapshot,
    hasLowQuota: true,
    loading: false,
    refreshing: false,
    runtimes: snapshot
      ? [
          {
            id: '@mindroom_dev:example.org:DEV1',
            userId: '@mindroom_dev:example.org',
            deviceId: 'DEV1',
            curveKey: 'curve-1',
          },
        ]
      : [],
    selectedRuntimeId: snapshot ? '@mindroom_dev:example.org:DEV1' : undefined,
    snapshot,
    snapshotsByRuntime: snapshot ? { '@mindroom_dev:example.org:DEV1': snapshot } : {},
    selectRuntime: vi.fn(),
    ensureLoaded: vi.fn(),
    refresh: vi.fn(),
    ...patch,
  };
};

let container: HTMLDivElement;
let root: Root;

const renderPage = (
  usage: UseProviderUsageResult,
  screenSize = ScreenSize.Desktop,
  personal?: React.ReactNode
) => {
  mocks.usage = usage;
  act(() => {
    root.render(
      <ScreenSizeProvider value={screenSize}>
        <MemoryRouter initialEntries={['/usage/']}>
          <UsagePage renderPersonal={() => personal} />
        </MemoryRouter>
      </ScreenSizeProvider>
    );
  });
};

const findTab = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (el) => el.textContent?.trim() === label
  );

describe('UsagePage (M1 · A+ Unified) & QuotaBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-23T20:00:00Z'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('can open Model accounts from Usage even when no quotas are ready', () => {
    mocks.usage = makeUsageState({ available: false, snapshot: undefined });
    let location: ReturnType<typeof useLocation> | undefined;
    function LocationObserver() {
      location = useLocation();
      return null;
    }
    act(() =>
      root.render(
        <MemoryRouter initialEntries={['/usage/']}>
          <LocationObserver />
          <RoutedDestinationTestProvider>
            <UsagePage />
          </RoutedDestinationTestProvider>
        </MemoryRouter>
      )
    );
    const manage = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Manage accounts'
    );
    expect(manage).toBeDefined();
    act(() => manage!.click());
    expect(location).toMatchObject({
      pathname: '/manage-connections/',
      search: '?view=models',
    });
  });

  it('shows personal usage without requiring an admin snapshot', () => {
    renderPage(
      makeUsageState({ snapshot: undefined }),
      ScreenSize.Mobile,
      <h2>My Codex accounts</h2>
    );
    expect(screen.getByRole('heading', { name: 'My Codex accounts' })).toBeTruthy();
    expect(screen.queryByTestId('usage-unavailable')).toBeNull();
  });

  it('renders unified KPIs, token & cache mix, subscription quotas with pace badges & model chips, and omits empty PAYG quota cards', () => {
    const snapshot = cloneFixture();
    snapshot.accounts[0]!.stale = true;
    snapshot.accounts[0]!.model_keys = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'];
    // Make Claude 7d window "On pace" (61% remaining vs 60% time left: 4.2d = 6048 mins from 20:00Z)
    snapshot.accounts[0]!.windows[1]!.remaining_percent = 61;
    snapshot.accounts[0]!.windows[1]!.resets_at = '2026-11-28T00:48:00Z';

    const usage = makeUsageState({ snapshot });
    renderPage(usage);

    expect(usage.ensureLoaded).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="total-cost-7d"]')?.textContent).toBe('$21.65');
    expect(container.querySelector('[data-testid="total-tokens-7d"]')?.textContent).toBe('31.6M');
    expect(screen.getByTestId('spend-trend-badge').parentElement).toBe(
      screen.getByTestId('total-cost-7d').parentElement
    );
    expect(container.querySelector('[data-testid="token-mix-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="cache-savings-badge"]')?.textContent).toContain(
      'Saved ~$6.85 via cache'
    );

    // Only the 3 subscription accounts render quota cards; PAYG Anthropic is NOT an empty card.
    expect(container.querySelectorAll('[data-account-card]')).toHaveLength(3);
    expect(container.querySelector('[data-account-card="anthropic:default"]')).toBeNull();
    expect(container.textContent).not.toContain('No subscription limit');

    // Pace ticks & explicit pace delta badges (ahead, on pace, fast burn; none for untimed OpenRouter).
    expect(container.querySelectorAll('[data-pace-tick]')).toHaveLength(4);
    const claudeCard = container.querySelector('[data-account-card="claude_code:default"]')!;
    expect(claudeCard.querySelector('[data-stale-badge]')).not.toBeNull();
    expect(claudeCard.textContent).toContain('62% left');
    expect(claudeCard.textContent).toContain('Resets in 2h 24m');
    expect(claudeCard.querySelector('[data-pace-tone="ahead"]')?.textContent).toBe('+14% ahead');
    expect(claudeCard.querySelector('[data-pace-tone="on_pace"]')?.textContent).toBe('On pace');
    expect(claudeCard.textContent).toContain('m6');
    expect(claudeCard.textContent).not.toContain('m7');
    const chipsToggle = claudeCard.querySelector<HTMLButtonElement>('[data-model-chips-toggle]')!;
    expect(chipsToggle.textContent).toBe('+2');
    expect(chipsToggle.getAttribute('aria-expanded')).toBe('false');
    expect(chipsToggle.getAttribute('title')).toBe('m7, m8');
    act(() => chipsToggle.click());
    expect(chipsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(chipsToggle.textContent).toBe('Hide');
    expect(claudeCard.textContent).toContain('m7');
    expect(claudeCard.textContent).toContain('m8');
    act(() => chipsToggle.click());
    expect(chipsToggle.getAttribute('aria-expanded')).toBe('false');
    expect(claudeCard.textContent).not.toContain('m7');

    const codexCard = container.querySelector('[data-account-card="codex:default"]')!;
    expect(codexCard.querySelector('[data-pace-tone="behind"]')?.textContent).toBe(
      '-50% fast burn'
    );

    const openRouterCard = container.querySelector('[data-account-card="openrouter:1"]')!;
    expect(openRouterCard.querySelector('[data-pace-badge]')).toBeNull();
    expect(openRouterCard.textContent).toContain('$31.60 / $50.00 left');

    const refreshButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]'
    )!;
    act(() => refreshButton.click());
    expect(usage.refresh).toHaveBeenCalledWith(true);
  });

  it('builds a 7-day UTC calendar window and computes 3-day spend trend over slots 4..6 vs 1..3', () => {
    const snapshot = cloneFixture();
    // Anchor at checked_at (2026-11-23) -> 7 slots: 2026-11-17..2026-11-23.
    const calendar = buildUsageCalendar7d(snapshot);
    expect(calendar.map((d) => d.day)).toEqual([
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
    ]);
    // Invalid daily_7d dates are ignored defensively without throwing RangeError.
    const invalidDatesSnap = {
      ...snapshot,
      daily_7d: [
        { day: '2026-13-01', by_account: { 'openrouter:1': 100 }, unattributed_tokens: 0 },
        { day: '2026-02-30', by_account: { 'openrouter:1': 100 }, unattributed_tokens: 0 },
      ],
    };
    expect(buildUsageCalendar7d(invalidDatesSnap)).toHaveLength(7);

    // Missing gap days (Nov 19 = slot 2, Nov 21 = slot 4) are filled with 0 tokens and null (unknown) cost.
    for (const gapIndex of [2, 4]) {
      expect(calendar[gapIndex]?.unattributed_tokens).toBe(0);
      expect(calendar[gapIndex]?.cost_by_account).toBeUndefined();
      expect(calendar[gapIndex]?.unattributed_cost_usd).toBeNull();
    }

    // 6 priced days (slots 1..6 = Nov 18..23): prior 3 = 30, last 3 = 39 -> +30% (warn).
    snapshot.daily_7d = [10, 10, 10, 12, 13, 14].map((cost, idx) => ({
      day: `2026-11-${18 + idx}`,
      by_account: { 'openrouter:1': 1_000_000 },
      unattributed_tokens: 0,
      cost_by_account: { 'openrouter:1': cost },
      unattributed_cost_usd: 0,
    }));
    renderPage(makeUsageState({ snapshot }));
    const upBadge = container.querySelector('[data-testid="spend-trend-badge"]')!;
    expect(upBadge.textContent).toBe('+30%');
    expect(upBadge.getAttribute('data-tone')).toBe('warn');

    // Negative trend: prior 3 = 60, last 3 = 45 -> -25% (ok).
    const downSnap = {
      ...snapshot,
      daily_7d: [20, 20, 20, 15, 15, 15].map((cost, idx) => ({
        day: `2026-11-${18 + idx}`,
        by_account: { 'openrouter:1': 1_000_000 },
        unattributed_tokens: 0,
        cost_by_account: { 'openrouter:1': cost },
        unattributed_cost_usd: 0,
      })),
    };
    renderPage(makeUsageState({ snapshot: downSnap }));
    const downBadge = container.querySelector('[data-testid="spend-trend-badge"]')!;
    expect(downBadge.textContent).toBe('-25%');
    expect(downBadge.getAttribute('data-tone')).toBe('ok');

    // Omitted when prior 3 calendar days (slots 1..3) have $0 spend.
    const zeroPriorSnap = {
      ...snapshot,
      daily_7d: [
        {
          day: '2026-11-22',
          by_account: { 'openrouter:1': 1_000_000 },
          unattributed_tokens: 0,
          cost_by_account: { 'openrouter:1': 12 },
        },
      ],
    };
    expect(computeSpendTrend3d(zeroPriorSnap, buildUsageCalendar7d(zeroPriorSnap))).toBeUndefined();
    renderPage(makeUsageState({ snapshot: zeroPriorSnap }));
    expect(container.querySelector('[data-testid="spend-trend-badge"]')).toBeNull();

    // Omitted when ANY active day in slots 1..6 has unknown/unpriced cost.
    const unpricedActiveSnap = {
      ...snapshot,
      daily_7d: [10, 10, 10, 12, 13, 14].map((cost, idx) => ({
        day: `2026-11-${18 + idx}`,
        by_account: { 'openrouter:1': 1_000_000 },
        unattributed_tokens: 0,
        ...(idx === 4 ? {} : { cost_by_account: { 'openrouter:1': cost } }),
      })),
    };
    expect(
      computeSpendTrend3d(unpricedActiveSnap, buildUsageCalendar7d(unpricedActiveSnap))
    ).toBeUndefined();
    renderPage(makeUsageState({ snapshot: unpricedActiveSnap }));
    expect(container.querySelector('[data-testid="spend-trend-badge"]')).toBeNull();
  });

  it('spans the trailing odd subscription card full-width on desktop, stacks on mobile, and skips section when no subscription accounts exist', () => {
    const snapshot = cloneFixture();
    renderPage(makeUsageState({ snapshot }), ScreenSize.Desktop);

    const grid = container.querySelector('[data-testid="usage-limits-grid"]')!;
    expect(grid.getAttribute('data-mobile')).toBeNull();
    expect(
      container.querySelector('[data-account-card="openrouter:1"]')!.getAttribute('data-span-full')
    ).toBe('true');

    renderPage(makeUsageState({ snapshot }), ScreenSize.Mobile);
    expect(
      container.querySelector('[data-testid="usage-limits-grid"]')!.getAttribute('data-mobile')
    ).toBe('true');
    expect(
      container.querySelector('[data-account-card="openrouter:1"]')!.getAttribute('data-span-full')
    ).toBeNull();

    // Mobile X-axis shows compact day-only labels ("17".."23") while keeping full date in aria-label.
    const mobileDay18 = container.querySelector<HTMLButtonElement>(
      'button[data-day="2026-11-18"]'
    )!;
    expect(mobileDay18.querySelector('span:last-child')?.textContent).toBe('18');
    expect(mobileDay18.getAttribute('aria-label')).toContain('Wed, Nov 18');

    // PAYG-only snapshot skips the Subscription quotas section entirely.
    const paygOnly = cloneFixture();
    paygOnly.accounts = [paygOnly.accounts[3]!];
    renderPage(makeUsageState({ snapshot: paygOnly }));
    expect(container.querySelector('[data-testid="subscription-quotas-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="daily-activity-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="where-usage-goes"]')).not.toBeNull();
  });

  it('renders 7 calendar bars, exact localized integer tokens in Day Detail, preserves unknown cost as —, and supports Spend/Tokens & Hide dominant', () => {
    const snapshot = cloneFixture();
    // Add an active unpriced day on the Nov 19 gap (Claude Code tokens only, no cost_by_account); Nov 21 stays empty.
    snapshot.daily_7d.push({
      day: '2026-11-19',
      by_account: { 'claude_code:default': 1_250_000 },
      unattributed_tokens: 0,
    });
    renderPage(makeUsageState({ snapshot }));

    const chartCard = container.querySelector('[data-testid="daily-activity-card"]')!;
    expect(chartCard.querySelectorAll('button[data-day]')).toHaveLength(7);
    expect(chartCard.textContent).toContain('Daily estimated spend');

    const day18Btn = chartCard.querySelector<HTMLButtonElement>('button[data-day="2026-11-18"]')!;
    const day19Btn = chartCard.querySelector<HTMLButtonElement>('button[data-day="2026-11-19"]')!;
    const day20Btn = chartCard.querySelector<HTMLButtonElement>('button[data-day="2026-11-20"]')!;
    const day21Btn = chartCard.querySelector<HTMLButtonElement>('button[data-day="2026-11-21"]')!;
    const day23Btn = chartCard.querySelector<HTMLButtonElement>('button[data-day="2026-11-23"]')!;

    // Defaults to latest day with visible spend (2026-11-23).
    expect(day23Btn.getAttribute('aria-pressed')).toBe('true');

    // Unpriced active day (Nov 19) and empty gap day (Nov 21) show "—" top labels and NO "$0.00" aria-label.
    expect(day19Btn.querySelector('span:first-child')?.textContent).toBe('—');
    expect(day19Btn.getAttribute('aria-label')).not.toContain('$0');
    expect(day21Btn.querySelector('span:first-child')?.textContent).toBe('—');
    expect(day21Btn.getAttribute('aria-label')).not.toContain('$0');

    // Day Detail Drawer shows exact localized integer tokens AND 7-day calendar average comparison.
    const drawer = () => container.querySelector('[data-testid="day-detail-drawer"]')!;
    expect(drawer().textContent).toContain('$5.25');
    expect(drawer().textContent).toContain('$4.30');
    expect(drawer().textContent).toContain('7,350,000 tok');
    expect(drawer().textContent).toContain('3,200,000');
    expect(drawer().textContent).toContain('1,500,000');
    // 7d spend avg = $21.65 / 7 = $3.0929; $5.25 vs $3.0929 -> +70% vs 7d avg.
    expect(drawer().querySelector('[data-testid="day-vs-avg-badge"]')?.textContent).toBe(
      '+70% vs 7d avg'
    );

    // Clicking unpriced active day (Nov 19) shows "—" cost (NOT $0.00), omits spend vs-avg badge, and shows exact tokens.
    act(() => day19Btn.click());
    expect(drawer().querySelector('[data-testid="day-detail-cost-unknown"]')?.textContent).toBe(
      '—'
    );
    expect(drawer().textContent).not.toContain('$0.00');
    expect(drawer().querySelector('[data-testid="day-vs-avg-badge"]')).toBeNull();
    expect(drawer().textContent).toContain('1,250,000 tok');

    // Clicking earlier priced day (Nov 20) updates selection and exact day totals.
    act(() => day20Btn.click());
    expect(day20Btn.getAttribute('aria-pressed')).toBe('true');
    expect(drawer().textContent).toContain('$5.53');
    expect(drawer().textContent).toContain('$4.45');
    expect(drawer().textContent).toContain('7,650,000 tok');

    // Hide dominant keeps visible text as accessible name and puts account hint in title + aria-description.
    const hideBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="hide-dominant-btn"]'
    )!;
    expect(hideBtn.getAttribute('aria-pressed')).toBe('false');
    expect(hideBtn.getAttribute('aria-label')).toBeNull();
    expect(hideBtn.getAttribute('title')).toContain('OpenRouter');
    expect(hideBtn.getAttribute('aria-description')).toContain('OpenRouter');
    expect(hideBtn.textContent).toBe('Hide dominant');

    act(() => hideBtn.click());
    expect(hideBtn.getAttribute('aria-pressed')).toBe('true');
    expect(hideBtn.textContent).toBe('Reset filter');
    expect(hideBtn.getAttribute('aria-label')).toBeNull();
    expect(hideBtn.getAttribute('aria-description')).toContain('OpenRouter');
    expect(drawer().querySelector('[data-day-account="openrouter:1"]')).toBeNull();
    expect(drawer().textContent).toContain('$1.08');

    act(() => hideBtn.click());
    expect(hideBtn.getAttribute('aria-pressed')).toBe('false');
    expect(drawer().querySelector('[data-day-account="openrouter:1"]')).not.toBeNull();

    // Switch to Tokens mode -> compact bar top ("4.5M"), exact drawer tokens, and no Hide dominant (no account >= 70%).
    const tokensMetricBtn = [...chartCard.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Tokens'
    )!;
    act(() => tokensMetricBtn.click());
    expect(tokensMetricBtn.getAttribute('aria-pressed')).toBe('true');
    expect(chartCard.textContent).toContain('Daily tokens');
    expect(day18Btn.querySelector('span:first-child')?.textContent).toBe('4.5M');
    expect(container.querySelector('[data-testid="hide-dominant-btn"]')).toBeNull();
  });

  it('switches Models/Agents/Accounts via click and keyboard arrows with ARIA tabpanel wiring, 7-day sparklines, and folded idle accounts', () => {
    const snapshot = cloneFixture();
    snapshot.partial = true;
    snapshot.unattributed_tokens_7d = 500_000;
    snapshot.daily_7d[snapshot.daily_7d.length - 1]!.unattributed_tokens = 500_000;
    snapshot.accounts.push({
      id: 'ollama:local',
      provider: 'ollama',
      display_name: 'Ollama',
      account_label: 'Local',
      plan: 'Local',
      model_keys: ['local-model'],
      windows: [],
      checked_at: '2026-11-23T20:00:00Z',
      stale: false,
      tokens_7d: 0,
      cost_usd_7d: null,
      cost_estimated: false,
    });
    renderPage(makeUsageState({ snapshot }));

    expect(container.querySelector('[data-testid="partial-data-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="day-unattributed-row"]')).not.toBeNull();

    // Verify ARIA tab <-> tabpanel linkage and roving tabindex.
    const modelsTab = findTab('Models')!;
    const agentsTab = findTab('Agents')!;
    const accountsTab = findTab('Accounts')!;
    const panel = container.querySelector('[role="tabpanel"]')!;
    expect(modelsTab.getAttribute('aria-selected')).toBe('true');
    expect(modelsTab.getAttribute('tabindex')).toBe('0');
    expect(agentsTab.getAttribute('tabindex')).toBe('-1');
    expect(modelsTab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(modelsTab.id);

    // Models sorted by spend desc -> google/gemini-3-pro first.
    const firstModelBtn = container.querySelector<HTMLButtonElement>('[data-breakdown-row]')!;
    expect(firstModelBtn.textContent).toContain('google/gemini-3-pro');
    expect(firstModelBtn.getAttribute('aria-expanded')).toBe('false');

    // Expand model row -> inline drawer with share, 7-slot calendar-aligned sparkline (0 dips on gaps 2 & 4), and mini token mix.
    act(() => firstModelBtn.click());
    expect(firstModelBtn.getAttribute('aria-expanded')).toBe('true');
    const drawer = container.querySelector('[data-testid="breakdown-drawer"]')!;
    expect(drawer.textContent).toContain('Share of 7d spend');
    const modelSparkSvg = drawer.querySelector('[data-sparkline]')!;
    expect(modelSparkSvg.getAttribute('role')).toBe('img');
    expect(modelSparkSvg.getAttribute('aria-hidden')).toBeNull();
    expect(modelSparkSvg.getAttribute('aria-label')).toBe(
      '7d trend: Nov 17 900K, Nov 18 850K, Nov 19 0, Nov 20 1.6M, Nov 21 0, Nov 22 1.6M, Nov 23 1.5M'
    );
    const modelSparkPts = modelSparkSvg
      .querySelector('polyline')
      ?.getAttribute('points')
      ?.trim()
      .split(/\s+/);
    expect(modelSparkPts).toHaveLength(7);
    expect(modelSparkPts?.[2]?.endsWith(',18.0')).toBe(true);
    expect(modelSparkPts?.[4]?.endsWith(',18.0')).toBe(true);
    expect(drawer.textContent).toContain('Cache read');

    // Keyboard ArrowRight switches Models -> Agents, focuses Agents tab, and updates aria-labelledby.
    act(() => {
      modelsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(agentsTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(agentsTab);
    expect(panel.getAttribute('aria-labelledby')).toBe(agentsTab.id);
    expect(container.querySelector('[data-testid="where-usage-goes"]')?.textContent).toContain(
      'code'
    );
    expect(container.querySelector('[data-testid="where-usage-goes"]')?.textContent).toContain(
      '310 runs'
    );

    // Expanding an Agent row also renders a 7-slot calendar-aligned sparkline with 0 dips on gap days.
    const firstAgentBtn = container.querySelector<HTMLButtonElement>('[data-breakdown-row]')!;
    act(() => firstAgentBtn.click());
    const agentSparkPts = container
      .querySelector('[data-testid="breakdown-drawer"] [data-sparkline] polyline')
      ?.getAttribute('points')
      ?.trim()
      .split(/\s+/);
    expect(agentSparkPts).toHaveLength(7);
    expect(agentSparkPts?.[2]?.endsWith(',18.0')).toBe(true);
    expect(agentSparkPts?.[4]?.endsWith(',18.0')).toBe(true);

    // In RTL direction, ArrowRight moves visually right (Agents -> Models) and ArrowLeft moves visually left (Models -> Agents).
    container.style.direction = 'rtl';
    act(() => {
      agentsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(modelsTab.getAttribute('aria-selected')).toBe('true');
    act(() => {
      modelsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(agentsTab.getAttribute('aria-selected')).toBe('true');
    container.style.direction = '';

    // Keyboard End jumps straight to Accounts tab.
    act(() => {
      agentsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(accountsTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(accountsTab);
    expect(container.querySelector('[data-testid="unattributed-row"]')).not.toBeNull();
    expect(container.querySelector('[data-idle-account="ollama:local"]')).toBeNull();

    // Expand Claude Code account -> 7-day calendar-aligned sparkline has 7 coordinate pairs!
    const claudeRow = container.querySelector<HTMLButtonElement>(
      '[data-breakdown-row="a:claude_code:default"]'
    )!;
    act(() => claudeRow.click());
    const sparkPoints = container
      .querySelector('[data-testid="breakdown-drawer"] [data-sparkline] polyline')
      ?.getAttribute('points')
      ?.trim()
      .split(/\s+/);
    expect(sparkPoints).toHaveLength(7);

    // Expand PAYG Anthropic account row -> shows model_keys chip ("haiku").
    const anthropicRow = container.querySelector<HTMLButtonElement>(
      '[data-breakdown-row="a:anthropic:default"]'
    )!;
    act(() => anthropicRow.click());
    expect(container.querySelector('[data-testid="breakdown-drawer"]')?.textContent).toContain(
      'haiku'
    );

    // Toggle idle accounts open and closed.
    const idleToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="idle-accounts-toggle"]'
    )!;
    expect(idleToggle.textContent).toContain('1 idle account (0 tokens in 7d)');
    expect(idleToggle.getAttribute('aria-expanded')).toBe('false');

    act(() => idleToggle.click());
    expect(idleToggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-idle-account="ollama:local"]')?.textContent).toContain(
      'Ollama · Local'
    );

    act(() => idleToggle.click());
    expect(container.querySelector('[data-idle-account="ollama:local"]')).toBeNull();
  });

  it('gracefully degrades for minimal v1 snapshots with no optional fields or cost data', () => {
    const minimal = makeMinimalV1();
    renderPage(makeUsageState({ snapshot: minimal }));

    expect(container.querySelector('[data-testid="total-cost-7d"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="usage-kpi-row"]')?.getAttribute('data-single')
    ).toBe('true');
    expect(container.querySelector('[data-testid="token-mix-card"]')).toBeNull();

    const chartCard = container.querySelector('[data-testid="daily-activity-card"]')!;
    expect(chartCard.textContent).toContain('Daily tokens');
    expect(chartCard.textContent).not.toContain('Spend ($)');

    expect(findTab('Models')).toBeUndefined();
    expect(findTab('Agents')).toBeUndefined();
    expect(findTab('Accounts')?.getAttribute('aria-selected')).toBe('true');

    const claudeRow = container.querySelector<HTMLButtonElement>(
      '[data-breakdown-row="a:claude_code:default"]'
    )!;
    act(() => claudeRow.click());
    const drawer = container.querySelector('[data-testid="breakdown-drawer"]')!;
    expect(drawer.textContent).toContain('Share of 7d tokens');
    expect(drawer.querySelector('[data-sparkline]')).not.toBeNull();
    expect(drawer.textContent).toContain('opus_native');
    expect(drawer.textContent).not.toContain('Cache read');
  });

  it('renders runtime switcher, resets hideDominant and showIdle on runtime switch, and shows quiet unavailable state with Retry', () => {
    const snap = cloneFixture();
    snap.daily_7d[0]!.cost_by_account!['anthropic:default'] = 0.4;
    snap.daily_7d[1]!.cost_by_account!['anthropic:default'] = 0.35;
    snap.accounts.push({
      id: 'ollama:local',
      provider: 'ollama',
      display_name: 'Ollama',
      account_label: 'Local',
      plan: 'Local',
      model_keys: [],
      windows: [],
      checked_at: '2026-11-23T20:00:00Z',
      stale: false,
      tokens_7d: 0,
      cost_usd_7d: null,
      cost_estimated: false,
    });
    const runtimes = [
      { id: '@mindroom_a:x:D1', userId: '@mindroom_a:x', deviceId: 'D1', curveKey: 'c1' },
      { id: '@mindroom_a:x:D2', userId: '@mindroom_a:x', deviceId: 'D2', curveKey: 'c2' },
    ];
    const runtimeA = makeUsageState({
      snapshot: snap,
      runtimes,
      selectedRuntimeId: '@mindroom_a:x:D1',
    });
    renderPage(runtimeA);

    // Toggle Hide dominant and open idle accounts on runtime A.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="hide-dominant-btn"]')!.click();
    });
    act(() => findTab('Accounts')!.click());
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="idle-accounts-toggle"]')!.click();
    });
    expect(
      container.querySelector('[data-testid="hide-dominant-btn"]')?.getAttribute('aria-pressed')
    ).toBe('true');
    expect(container.querySelector('[data-idle-account="ollama:local"]')).not.toBeNull();

    const picker = screen.getByRole('button', { name: 'Runtime' });
    expect(picker.textContent).toBe('@mindroom_a:x (D1)');
    fireEvent.click(picker);
    expect(screen.getByRole('menuitemradio', { checked: true }).textContent).toBe(
      '@mindroom_a:x (D1)'
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: '@mindroom_a:x (D2)' }));
    expect(runtimeA.selectRuntime).toHaveBeenCalledWith('@mindroom_a:x:D2');

    // Switching selectedRuntimeId cleanly resets hideDominant and showIdle.
    renderPage(
      makeUsageState({
        snapshot: snap,
        runtimes,
        selectedRuntimeId: '@mindroom_a:x:D2',
      })
    );
    expect(picker.textContent).toBe('@mindroom_a:x (D2)');
    expect(
      container.querySelector('[data-testid="hide-dominant-btn"]')?.getAttribute('aria-pressed')
    ).toBe('false');
    act(() => findTab('Accounts')!.click());
    expect(container.querySelector('[data-idle-account="ollama:local"]')).toBeNull();

    const unavailable = makeUsageState({ snapshot: undefined, available: false });
    renderPage(unavailable);
    expect(container.querySelector('[data-testid="usage-unavailable"]')).not.toBeNull();
    const retry = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Retry')
    )!;
    act(() => retry.click());
    expect(unavailable.refresh).toHaveBeenCalledWith(true);
  });

  it('keeps Refresh with the title and before the runtime controls on phones', () => {
    const ready = makeUsageState();
    const other = { id: 'second', userId: '@bench:example.org', deviceId: 'TWO', curveKey: '2' };
    const usage = { ...ready, runtimes: [...ready.runtimes, other] };
    renderPage(usage, ScreenSize.Mobile);

    const heading = screen.getByRole('heading', { name: 'Usage & Limits' });
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    const runtime = screen.getByRole('button', { name: 'Runtime' });
    const updated = screen.getByText(/just now/);
    expect(heading.parentElement?.nextElementSibling).toBe(refresh);
    expect(refresh.nextElementSibling?.contains(runtime)).toBe(true);
    expect(refresh.nextElementSibling?.contains(updated)).toBe(true);
    fireEvent.click(refresh);
    expect(usage.refresh).toHaveBeenCalledWith(true);

    renderPage({ ...usage, refreshing: true }, ScreenSize.Mobile);
    const refreshing = screen.getByRole('button', { name: 'Refresh' });
    expect(refreshing.hasAttribute('disabled')).toBe(true);
    refreshing.click();
    expect(usage.refresh).toHaveBeenCalledOnce();
  });

  it('shows Not signed in / Usage limits unavailable for subscription providers with empty windows while keeping uncapped metered accounts out of quotas', () => {
    const snapshot = cloneFixture();
    snapshot.accounts = [
      {
        ...snapshot.accounts[1]!,
        id: 'codex:not-signed-in',
        provider: 'codex',
        display_name: 'Codex',
        windows: [],
        unavailable_reason: 'not_signed_in',
      },
      {
        ...snapshot.accounts[0]!,
        id: 'claude_code:probe-failed',
        provider: 'claude_code',
        display_name: 'Claude Code',
        windows: [],
        unavailable_reason: 'probe_failed',
      },
      {
        ...snapshot.accounts[0]!,
        id: 'claude_code:empty-null',
        provider: 'claude_code',
        display_name: 'Claude Code',
        account_label: 'Alt',
        windows: [],
        unavailable_reason: null,
      },
      {
        ...snapshot.accounts[2]!,
        id: 'openrouter:uncapped',
        provider: 'openrouter',
        display_name: 'OpenRouter',
        account_label: null,
        plan: null,
        windows: [],
        unavailable_reason: null,
      },
    ];
    renderPage(makeUsageState({ snapshot }));

    expect(
      container.querySelector('[data-account-card="codex:not-signed-in"]')?.textContent
    ).toContain('Not signed in');
    expect(
      container.querySelector('[data-account-card="claude_code:probe-failed"]')?.textContent
    ).toContain('Usage limits unavailable');
    expect(
      container.querySelector('[data-account-card="claude_code:empty-null"]')?.textContent
    ).toContain('Usage limits unavailable');
    expect(container.querySelector('[data-account-card="openrouter:uncapped"]')).toBeNull();
    expect(container.textContent).not.toContain('No subscription limit');
  });

  it('disambiguates colliding account names and assigns distinct colors across cards, day detail, and Accounts breakdown', () => {
    const snapshot = makeMinimalV1();
    const or1 = snapshot.accounts[2]!;
    const or2 = {
      ...JSON.parse(JSON.stringify(or1)),
      id: 'openrouter:2',
      tokens_7d: 3_100_000,
    };
    snapshot.accounts = [or1, or2];
    snapshot.daily_7d = [
      {
        day: '2026-11-17',
        by_account: { 'openrouter:1': 900_000, 'openrouter:2': 400_000 },
        unattributed_tokens: 0,
      },
    ];
    renderPage(makeUsageState({ snapshot }));

    expect(container.querySelector('[data-account-card="openrouter:1"]')?.textContent).toContain(
      'OpenRouter · #1'
    );
    expect(container.querySelector('[data-account-card="openrouter:2"]')?.textContent).toContain(
      'OpenRouter · #2'
    );

    const dayDetail = container.querySelector('[data-testid="day-detail-drawer"]')!;
    expect(dayDetail.querySelector('[data-day-account="openrouter:1"]')?.textContent).toContain(
      'OpenRouter · #1'
    );
    expect(dayDetail.querySelector('[data-day-account="openrouter:2"]')?.textContent).toContain(
      'OpenRouter · #2'
    );
    const dot1 = dayDetail.querySelector<HTMLElement>(
      '[data-day-account="openrouter:1"] span[aria-hidden="true"]'
    )?.style.backgroundColor;
    const dot2 = dayDetail.querySelector<HTMLElement>(
      '[data-day-account="openrouter:2"] span[aria-hidden="true"]'
    )?.style.backgroundColor;
    expect(dot1).toBeTruthy();
    expect(dot2).toBeTruthy();
    expect(dot1).not.toBe(dot2);

    const breakdown = container.querySelector('[data-testid="where-usage-goes"]')!;
    expect(breakdown.textContent).toContain('OpenRouter · #1');
    expect(breakdown.textContent).toContain('OpenRouter · #2');

    const fullFixture = cloneFixture();
    const used = new Set<string>();
    const allocated = fullFixture.accounts.map((a, idx) => accountChartColor(a, idx, used));
    expect(new Set(allocated).size).toBe(fullFixture.accounts.length);
  });

  it('updates reset countdowns and pace ticks on a 2-hour-old snapshot using an independent minute clock', () => {
    vi.setSystemTime(new Date('2026-11-23T22:00:00Z'));
    const snapshot = cloneFixture();
    snapshot.checked_at = '2026-11-23T20:00:00Z';
    snapshot.accounts[0]!.windows[0]!.resets_at = '2026-11-23T22:05:00Z';
    renderPage(makeUsageState({ snapshot }));

    const claudeCard = () => container.querySelector('[data-account-card="claude_code:default"]')!;
    expect(claudeCard().textContent).toContain('Resets in 5m');
    expect(claudeCard().querySelectorAll('[data-pace-badge]')).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    expect(claudeCard().textContent).toContain('Resets in 3m');

    act(() => {
      vi.advanceTimersByTime(4 * 60_000);
    });
    expect(claudeCard().textContent).toContain('Resets soon');
    const firstTick = claudeCard().querySelector<HTMLElement>('[data-pace-tick]')!;
    expect(firstTick.style.insetInlineStart).toBe('0%');
    // Expired quota window suppresses its pace delta badge while the active 7-day window keeps its badge.
    expect(claudeCard().querySelectorAll('[data-pace-badge]')).toHaveLength(1);
    expect(claudeCard().textContent).not.toContain('+62% ahead');

    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });

  it('maps model keys unambiguously and formats locale-aware percentages & compact USD', () => {
    const { accounts } = cloneFixture();
    expect(singleAccountForModels(accounts, ['opus_native', 'sonnet_native'])?.id).toBe(
      'claude_code:default'
    );
    expect(singleAccountForModels(accounts, [])).toBeUndefined();
    expect(singleAccountForModels(accounts, ['opus_native', 'haiku'])).toBeUndefined();
    expect(singleAccountForModels(accounts, ['opus_native', 'unknown'])).toBeUndefined();

    expect(formatWholePercent(62, 'en')).toBe('62%');
    expect(formatWholePercent(62, 'tr')).toBe('%62');
    expect(formatWholePercent(62, 'fr')).toBe('62\u00a0%');

    expect(formatSignedPercent(0.3, 'en')).toBe('+30%');
    expect(formatSignedPercent(-0.25, 'en')).toBe('-25%');
    expect(formatSignedPercent(0, 'en')).toBe('0%');
    expect(formatSignedPercent(0.3, 'tr')).toBe('+%30');

    expect(formatUsd(0, 'en')).toBe('$0.00');
    expect(formatUsd(0.004, 'en')).toBe('<$0.01');
    expect(formatUsd(0.01, 'en')).toBe('$0.01');
    expect(formatUsd(2.45, 'en')).toBe('$2.45');

    expect(formatShortUsd(0, 'en')).toBe('$0');
    expect(formatShortUsd(0.004, 'en')).toBe('<$0.01');
    expect(formatShortUsd(0.04, 'en')).toBe('$0.04');
    expect(formatShortUsd(2.45, 'en')).toBe('$2.45');
    expect(formatShortUsd(42, 'en')).toBe('$42');
    expect(formatShortUsd(1250, 'en')).toBe('$1.3K');

    // Sub-cent daily spend renders "<$0.01" (not "$0.00") in bar top, bar aria-label, and Day Detail totals & rows.
    const subCent = cloneFixture();
    subCent.daily_7d.push({
      day: '2026-11-21',
      by_account: { 'anthropic:default': 1200 },
      unattributed_tokens: 0,
      cost_by_account: { 'anthropic:default': 0.004 },
    });
    renderPage(makeUsageState({ snapshot: subCent }));
    const subCentBar = container.querySelector<HTMLButtonElement>('button[data-day="2026-11-21"]')!;
    expect(subCentBar.querySelector('span:first-child')?.textContent).toBe('<$0.01');
    expect(subCentBar.getAttribute('aria-label')).toContain('<$0.01');
    expect(subCentBar.getAttribute('aria-label')).not.toContain('$0.00');
    act(() => subCentBar.click());
    const subCentDrawer = container.querySelector('[data-testid="day-detail-drawer"]')!;
    expect(subCentDrawer.textContent).toContain('<$0.01');
    expect(subCentDrawer.textContent).not.toContain('$0.00');
    expect(
      subCentDrawer.querySelector('[data-day-account="anthropic:default"]')?.textContent
    ).toContain('<$0.01');
  });

  it('renders loading, empty-accounts, empty-daily, zero-day, and zero-mix states cleanly', () => {
    renderPage(makeUsageState({ snapshot: undefined, available: false, loading: true }));
    expect(container.textContent).toContain('Checking provider usage');

    const empty = makeMinimalV1();
    empty.accounts = [];
    empty.daily_7d = [];
    renderPage(makeUsageState({ snapshot: empty }));
    expect(container.textContent).toContain('No provider accounts reported yet.');

    const noDaily = cloneFixture();
    noDaily.daily_7d = [];
    noDaily.token_mix_7d = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    };
    noDaily.cache_savings_usd_7d = 0;
    renderPage(makeUsageState({ snapshot: noDaily }));
    expect(container.querySelector('[data-testid="token-mix-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="cache-savings-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="daily-activity-card"]')?.textContent).toContain(
      'No daily usage recorded in the last 7 days.'
    );
    expect(container.querySelector('[data-testid="day-detail-drawer"]')).toBeNull();

    // Clicking an empty calendar gap day (2026-11-21) shows quiet empty-day message in drawer.
    const sparse = cloneFixture();
    renderPage(makeUsageState({ snapshot: sparse }));
    const emptyDayBtn = container.querySelector<HTMLButtonElement>(
      'button[data-day="2026-11-21"]'
    )!;
    act(() => emptyDayBtn.click());
    expect(container.querySelector('[data-testid="day-detail-drawer"]')?.textContent).toContain(
      'No usage recorded on this day.'
    );
  });

  it('falls back cleanly when switching from a rich snapshot to a minimal v1 snapshot on the same runtime', () => {
    const rich = cloneFixture();
    rich.daily_7d[0]!.cost_by_account!['anthropic:default'] = 0.4;
    rich.daily_7d[1]!.cost_by_account!['anthropic:default'] = 0.35;
    renderPage(makeUsageState({ snapshot: rich }));
    act(() => findTab('Agents')!.click());
    expect(findTab('Agents')?.getAttribute('aria-selected')).toBe('true');

    act(() => {
      container.querySelector<HTMLButtonElement>('button[data-day="2026-11-17"]')!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="hide-dominant-btn"]')!.click();
    });

    const minimal = makeMinimalV1();
    minimal.daily_7d = [
      { day: '2026-11-20', by_account: { 'claude_code:default': 500_000 }, unattributed_tokens: 0 },
    ];
    renderPage(makeUsageState({ snapshot: minimal }));

    expect(findTab('Accounts')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="daily-activity-card"]')?.textContent).toContain(
      'Daily tokens'
    );
    expect(container.querySelector('[data-testid="hide-dominant-btn"]')).toBeNull();

    const creditOnly = cloneFixture();
    creditOnly.accounts = [creditOnly.accounts[2]!];
    renderPage(makeUsageState({ snapshot: creditOnly }));
    expect(
      container.querySelector('[data-testid="subscription-quotas-section"]')?.textContent
    ).not.toContain('Tick = even-pace target');
  });
});
