// @vitest-environment jsdom
import i18next from 'i18next';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disclosure,
  makeTrigger,
  NOW,
  renderDialog,
  ROOM_ID,
  stubScrollIntoView,
  button,
} from './RoomTriggersDialog.test.shared';
import type { RoomTrigger } from './roomTriggersApi';
import * as s from '../schedules/roomSchedules.css';
import { SCROLL_HEADER_HEIGHT_PROPERTY } from '../ui/page/scrollHeaderInset';
import * as css from './roomTriggers.css';

const mocks = vi.hoisted(() => ({
  copy: vi.fn(async (_id: string, _button?: Element | null) => true),
}));
vi.mock('../lib/dom', async (original) => ({
  ...(await original<typeof import('../lib/dom')>()),
  copyToClipboard: mocks.copy,
}));

const scriptCheck: NonNullable<RoomTrigger['scriptCheck']> = {
  executingAgent: 'poller',
  pollIntervalSeconds: 300,
  lastRunAt: NOW - 42_000,
  consecutiveErrors: 3,
  autoWakeCount: 0,
  lastErrorCode: 'bad_response',
  lastErrorMessage: 'Unexpected result',
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mocks.copy.mockClear();
});

describe('RoomTriggersDialog', () => {
  it('starts active-first with quiet, collapsed rows and falls back to Off when the last active trigger is disabled', async () => {
    const active = makeTrigger();
    const off = makeTrigger({
      triggerId: 'tr_pr',
      kind: 'github_pr',
      description: 'Release PR',
      enabled: false,
      disabledReason: 'pr_closed',
    });
    const { rerenderDialog, onToggleTrigger } = renderDialog({ triggers: [], loading: true });
    rerenderDialog({ triggers: [active, off], loading: false });
    expect(button('Active 1').getAttribute('aria-pressed')).toBe('true');
    const search = screen.getByRole('textbox', { name: 'Search triggers' });
    expect(document.activeElement).not.toBe(search);
    const sticky = search.closest('header');
    expect(sticky?.closest('[data-page-scroll-header]')).toBeTruthy();
    expect(sticky?.contains(button('Active 1'))).toBe(true);
    expect(sticky?.contains(screen.getByRole('heading', { name: 'Triggers' }))).toBe(true);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    const title = screen.getByText('Design triage');
    expect(title.classList.contains(css.TitleClamped)).toBe(true);
    expect(screen.getByText('Room watch').closest(`.${css.Subtitle}`)?.textContent).toMatch(
      /Room watch.*Last fired/
    );
    expect(screen.queryByRole('region', { name: 'Prompt' })).toBeNull();
    expect(screen.queryByText('On', { exact: true })).toBeNull();

    fireEvent.click(button('All 2'));
    const offRow = within(disclosure('Release PR').closest('article')!);
    expect(offRow.getByText('Off', { exact: true })).toBeTruthy();
    expect(offRow.getByText('GitHub PR')).toBeTruthy();
    expect(offRow.getByText('PR closed')).toBeTruthy();
    fireEvent.click(button('Off 1'));
    expect(offRow.queryByText('Off', { exact: true })).toBeNull();
    fireEvent.click(button('Active 1'));
    fireEvent.click(disclosure('Design triage'));
    fireEvent.click(button('Disable'));
    expect(onToggleTrigger).toHaveBeenCalledWith('tr_watch', false);
    await screen.findByRole('button', { name: 'Disable' });
    rerenderDialog({ triggers: [{ ...active, enabled: false, disabledReason: 'manual' }, off] });
    expect(screen.queryByRole('group', { name: 'Filter triggers by status' })).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(disclosure('Design triage').getAttribute('aria-expanded')).toBe('true');
    expect(button('Enable')).toBeTruthy();
  });

  it('keeps localized filter counts and pressed state when selection changes', async () => {
    const language = i18next.language;
    i18next.addResource('bn', 'translation', 'roomTriggers.filterLabel', 'ট্রিগার ফিল্টার');
    try {
      await i18next.changeLanguage('bn');
      renderDialog({
        triggers: [makeTrigger(), makeTrigger({ triggerId: 'off', enabled: false })],
      });
      const filters = within(screen.getByRole('group', { name: 'ট্রিগার ফিল্টার' }));
      const active = filters.getByRole('button', { name: 'Active ১', pressed: true });
      const off = filters.getByRole('button', { name: 'Off ১', pressed: false });
      const all = filters.getByRole('button', { name: 'All ২', pressed: false });
      fireEvent.click(all);
      expect(all.getAttribute('aria-pressed')).toBe('true');
      expect(active.getAttribute('aria-pressed')).toBe('false');
      expect(off.getAttribute('aria-pressed')).toBe('false');
      expect(screen.getAllByRole('article')).toHaveLength(2);
    } finally {
      cleanup();
      await i18next.changeLanguage(language);
      i18next.removeResourceBundle('bn', 'translation');
    }
  });

  it('shows Off without a disabled reason when all triggers are off and filters are hidden', () => {
    renderDialog({ triggers: [makeTrigger({ enabled: false, disabledReason: null })] });
    expect(screen.queryByRole('group', { name: 'Filter triggers by status' })).toBeNull();
    expect(within(disclosure('Design triage')).getByText('Off', { exact: true })).toBeTruthy();
  });

  it.each([undefined, 'tr_watch'])(
    'keeps the disabled row open when filter pills first appear (highlight: %s)',
    async (highlightTriggerId) => {
      const first = makeTrigger();
      const second = makeTrigger({ triggerId: 'tr_second', description: 'Second active' });
      const { onToggleTrigger, rerenderDialog } = renderDialog({
        triggers: [first, second],
        highlightTriggerId,
      });
      expect(screen.queryByRole('group', { name: 'Filter triggers by status' })).toBeNull();
      const toggle = disclosure('Design triage');
      if (!highlightTriggerId) fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(button('Disable'));
      expect(onToggleTrigger).toHaveBeenCalledWith('tr_watch', false);
      await screen.findByRole('button', { name: 'Disable' });

      rerenderDialog({
        triggers: [{ ...first, enabled: false, disabledReason: 'manual' }, second],
      });
      expect(button('All 2').getAttribute('aria-pressed')).toBe('true');
      expect(disclosure('Design triage')).toBe(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      const row = within(toggle.closest('article')!);
      expect(row.getByRole('button', { name: 'Enable' })).toBeTruthy();
      expect(row.getByText('Off', { exact: true })).toBeTruthy();
    }
  );

  it('searches row fields case-insensitively, preserves the query across tabs, and offers a matching broader view', () => {
    renderDialog({
      triggers: [
        makeTrigger({
          kind: 'script_check',
          agent: 'Triage helper',
          sourceId: 'repo-watch',
          scriptCheck,
        }),
        makeTrigger({
          triggerId: 'tr_other',
          kind: 'github_pr',
          description: 'Archive changes',
          enabled: false,
        }),
      ],
    });
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search triggers' });
    search.focus();
    for (const value of [
      '  DESIGN triage  ',
      'TR_WATCH',
      'script check',
      'triage helper',
      'poller',
      '@alice',
      'repo-watch',
      'Summarize new issues',
    ]) {
      fireEvent.change(search, { target: { value } });
      expect(disclosure('Design triage')).toBeTruthy();
      expect(document.activeElement).toBe(search);
    }
    fireEvent.change(search, { target: { value: 'archive' } });
    expect(screen.getByText('No matching triggers')).toBeTruthy();
    fireEvent.click(button('Show all (1)'));
    expect(disclosure('Archive changes')).toBeTruthy();
    fireEvent.click(button('Off 1'));
    expect(search.value).toBe('archive');
    fireEvent.click(button('Active 1'));
    const empty = screen.getByText('No matching triggers').parentElement!;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear search' }));
    expect(search.value).toBe('');
    expect(disclosure('Design triage')).toBeTruthy();
  });

  it('matches ASCII trigger IDs in the Turkish locale', async () => {
    const language = i18next.language;
    i18next.addResource('tr', 'translation', 'roomTriggers.searchLabel', 'Tetikleyicileri ara');
    try {
      await i18next.changeLanguage('tr');
      renderDialog({ triggers: [makeTrigger({ triggerId: 'tr_build' })] });
      fireEvent.change(screen.getByRole('textbox', { name: 'Tetikleyicileri ara' }), {
        target: { value: 'TR_BUILD' },
      });
      expect(disclosure('Design triage')).toBeTruthy();
    } finally {
      cleanup();
      await i18next.changeLanguage(language);
      i18next.removeResourceBundle('tr', 'translation');
    }
  });

  it('expands only one drawer, clamps and resets prompts, and provides details and clipboard fallback', async () => {
    const prompt = 'Read the release notes.\n'.repeat(12);
    const rich = makeTrigger({
      prompt,
      kind: 'script_check',
      scriptCheck,
      relation: 'watch',
      agent: 'reviewer',
      sourceId: 'docs',
      once: true,
      silent: true,
      draftOnly: true,
      reopenOnFire: true,
      expiresAt: NOW + 90_000,
    });
    const simple = makeTrigger({ triggerId: 'tr_simple', description: '', prompt: ' \n ' });
    const { onOpenThread, rerenderDialog } = renderDialog({ triggers: [rich, simple] });
    fireEvent.click(disclosure('Design triage'));
    expect(screen.getByText('Design triage').classList.contains(css.TitleClamped)).toBe(false);
    const promptRegion = screen.getByRole('region', { name: 'Prompt' });
    const paragraph = promptRegion.querySelector('p')!;
    const assertClamp = (clamped: boolean) =>
      expect(paragraph.classList.contains(s.PromptClamped)).toBe(clamped);
    assertClamp(true);
    fireEvent.click(button('Show full prompt'));
    assertClamp(false);
    fireEvent.click(button('Show less'));
    assertClamp(true);
    fireEvent.click(button('Show full prompt'));
    rerenderDialog({ triggers: [{ ...rich, prompt: `${prompt}Include the changelog.` }, simple] });
    assertClamp(true);
    expect(screen.queryByText('Trigger ID')).toBeNull();
    fireEvent.click(button('Open thread'));
    expect(onOpenThread).toHaveBeenCalledWith('$triage-thread', ROOM_ID);

    const copy = button('Copy ID');
    fireEvent.click(copy);
    expect((await screen.findByText('Copied')).getAttribute('role')).toBe('status');
    expect(mocks.copy).toHaveBeenCalledWith('tr_watch', copy);
    mocks.copy.mockResolvedValueOnce(false);
    fireEvent.click(copy);
    await screen.findByText('Could not copy. Select the Trigger ID in Details.');
    const details = screen.getByText('Trigger ID').closest('dl')!;
    const metadata = Object.fromEntries(
      [...details.querySelectorAll('dt')].map((dt) => [
        dt.textContent,
        dt.nextElementSibling?.textContent,
      ])
    );
    expect(metadata).toEqual({
      'Trigger ID': 'tr_watch',
      Status: 'On',
      Kind: 'Script check · docs',
      Relation: 'Watching this room',
      Destination: 'Thread',
      Agent: 'reviewer',
      'Executing agent': 'poller',
      Options: 'One-shot · Silent · Draft only · Reopens thread',
      Owner: expect.stringContaining('alice'),
      'Last fired': expect.any(String),
      Expires: expect.any(String),
      'Last checked': expect.any(String),
      'Check interval': '5m',
      'Consecutive errors': '3',
      'Auto-wakes': '0',
    });
    expect([...details.querySelectorAll('time')].map((el) => el.dateTime)).toEqual(
      [rich.lastFiredAt!, rich.expiresAt!, scriptCheck.lastRunAt!].map((ts) =>
        new Date(ts).toISOString()
      )
    );
    fireEvent.click(button('Hide details'));
    expect(details.isConnected).toBe(false);
    fireEvent.click(button('Show full prompt'));
    fireEvent.click(disclosure('tr_simple'));
    expect(disclosure('Design triage').getAttribute('aria-expanded')).toBe('false');
    expect(promptRegion.isConnected).toBe(false);
    expect(screen.queryByRole('region', { name: 'Prompt' })).toBeNull();
    fireEvent.click(disclosure('Design triage'));
    expect(
      screen
        .getByRole('region', { name: 'Prompt' })
        .querySelector('p')
        ?.classList.contains(s.PromptClamped)
    ).toBe(true);
  });

  it('shows an unknown, redacted trigger without owner-only controls', () => {
    renderDialog({
      triggers: [
        makeTrigger({
          kind: 'future_trigger',
          prompt: null,
          ownerUserId: '@alice:example.org',
          canManage: false,
        }),
      ],
    });
    const toggle = disclosure('Design triage');
    expect(within(toggle).getByText('Trigger', { exact: true })).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: /^(Enable|Disable|Delete)$/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Prompt' })).toBeNull();
    fireEvent.click(button('Details'));
    const details = within(screen.getByText('Trigger ID').closest('dl')!);
    expect(details.getByText('tr_watch', { exact: true })).toBeTruthy();
    expect(details.getByText('Trigger', { exact: true })).toBeTruthy();
    expect(details.getByText('Owner').nextElementSibling?.textContent).toContain('alice');
  });

  it('clears copied feedback 1.8 seconds after the most recent success', async () => {
    vi.useFakeTimers();
    renderDialog();
    fireEvent.click(disclosure('Design triage'));
    const copy = button('Copy ID');
    await act(async () => {
      fireEvent.click(copy);
    });
    expect(screen.getByRole('status').textContent).toBe('Copied');
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    await act(async () => {
      fireEvent.click(copy);
    });
    act(() => {
      vi.advanceTimersByTime(1799);
    });
    expect(screen.getByRole('status').textContent).toBe('Copied');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('surfaces current warnings without repeating them in the row or exposing old or redacted errors', () => {
    const paused = makeTrigger({
      kind: 'script_check',
      pausedReason: 'Waiting for access',
      scriptCheck,
    });
    const { rerenderDialog } = renderDialog({ triggers: [paused] });
    expect(disclosure('Design triage').textContent?.match(/Paused/g)).toHaveLength(1);
    fireEvent.click(disclosure('Design triage'));
    expect(screen.getByText('Paused: Waiting for access')).toBeTruthy();
    expect(screen.getByText('Unexpected result')).toBeTruthy();
    expect(screen.getByText('bad_response')).toBeTruthy();
    rerenderDialog({
      triggers: [
        { ...paused, pausedReason: null, scriptCheck: { ...scriptCheck, consecutiveErrors: 1 } },
      ],
    });
    expect(disclosure('Design triage').textContent?.match(/1 error/g)).toHaveLength(1);
    for (const consecutiveErrors of [0, null]) {
      rerenderDialog({
        triggers: [
          { ...paused, pausedReason: null, scriptCheck: { ...scriptCheck, consecutiveErrors } },
        ],
      });
      expect(screen.queryByText('Unexpected result')).toBeNull();
      expect(screen.queryByText(/^\d+ errors?$/)).toBeNull();
    }
    rerenderDialog({
      triggers: [
        {
          ...paused,
          enabled: false,
          disabledReason: 'manual',
          scriptCheck: { ...scriptCheck, consecutiveErrors: 2 },
        },
      ],
    });
    const row = within(disclosure('Design triage').closest('article')!);
    expect(row.queryByText(/^Paused/)).toBeNull();
    expect(row.queryByText(/^2 errors/)).toBeNull();
    expect(row.queryByText('Unexpected result')).toBeNull();
    fireEvent.click(button('Details'));
    expect(row.getByText('Consecutive errors').nextElementSibling?.textContent).toBe('2');
  });

  it('suppresses Enable for explicit expiry and for a manually disabled row as its expiry passes', () => {
    vi.useFakeTimers();
    const expired = makeTrigger({ enabled: false, disabledReason: 'expired', expiresAt: null });
    const pending = makeTrigger({
      triggerId: 'tr_future',
      description: 'Future expiry',
      enabled: false,
      disabledReason: 'manual',
      expiresAt: Date.now() + 1000,
    });
    renderDialog({ triggers: [expired, pending] });
    fireEvent.click(disclosure('Design triage'));
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull();
    expect(screen.getByText('Extend expiry before enabling.')).toBeTruthy();
    fireEvent.click(disclosure('Future expiry'));
    button('Enable').focus();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull();
    expect(screen.getByText('Extend expiry before enabling.')).toBeTruthy();
    expect(document.activeElement).toBe(disclosure('Future expiry'));
  });

  it('groups only rows targeting the current thread in this room, after filtering', () => {
    const other = makeTrigger({
      triggerId: 'tr_other',
      description: 'Elsewhere',
      targetRoomId: '!other:example.org',
    });
    const same = makeTrigger();
    const implicit = makeTrigger({
      triggerId: 'tr_implicit',
      description: 'Implicit room',
      targetRoomId: null,
    });
    renderDialog({ openThreadId: '$triage-thread', triggers: [other, same, implicit] });
    expect(screen.getAllByRole('heading', { level: 3 }).map((el) => el.textContent)).toEqual([
      'This thread',
      'Elsewhere in this room',
    ]);
    expect(screen.getAllByRole('article').map((el) => el.dataset.triggerId)).toEqual([
      'tr_watch',
      'tr_implicit',
      'tr_other',
    ]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search triggers' }), {
      target: { value: 'implicit' },
    });
    expect(screen.queryByRole('heading', { name: 'This thread' })).toBeNull();
    expect(screen.getByRole('heading', { level: 3, name: /^Implicit room/ })).toBeTruthy();
  });

  it('reveals user-opened disclosures and collapsed prompt toggles, not refetches', () => {
    const first = makeTrigger({ prompt: 'Read the release notes.\n'.repeat(20) });
    const second = makeTrigger({ triggerId: 'tr_next', description: 'Next row' });
    const { rerenderDialog } = renderDialog({ triggers: [first, second] });
    const scrollIntoView = vi.fn();
    const restore = stubScrollIntoView(scrollIntoView);
    try {
      const firstToggle = disclosure('Design triage');
      const secondToggle = disclosure('Next row');
      fireEvent.click(firstToggle);
      fireEvent.click(button('Show full prompt'));
      rerenderDialog({
        triggers: [{ ...first, prompt: `${first.prompt}Add an example.` }, { ...second }],
      });
      expect(scrollIntoView.mock.contexts).toEqual([firstToggle]);

      fireEvent.click(button('Show full prompt'));
      const promptToggle = button('Show less');
      fireEvent.click(promptToggle);
      expect(scrollIntoView.mock.contexts).toEqual([firstToggle, promptToggle]);
      fireEvent.click(button('Show full prompt'));
      fireEvent.click(secondToggle);
      expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
      expect(scrollIntoView.mock.contexts).toEqual([firstToggle, promptToggle, secondToggle]);
      expect(scrollIntoView.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ block: 'nearest' }])
      );

      rerenderDialog({ triggers: [{ ...first }, { ...second }] });
      expect(scrollIntoView).toHaveBeenCalledTimes(3);
    } finally {
      restore();
    }
  });

  it('syncs the taller header inset before scrolling and focusing a late-loaded disclosure', () => {
    const { rerenderDialog } = renderDialog({
      triggers: [],
      loading: true,
      highlightTriggerId: 'tr_watch',
    });
    const header = screen
      .getByRole('dialog')
      .querySelector<HTMLElement>('[data-page-scroll-header]')!;
    const frame = header.parentElement!.parentElement!;
    frame.style.setProperty(SCROLL_HEADER_HEIGHT_PROPERTY, '48px');
    const height = vi.spyOn(header, 'offsetHeight', 'get').mockReturnValue(112);
    const scrollIntoView = vi.fn(() => {
      expect(frame.style.getPropertyValue(SCROLL_HEADER_HEIGHT_PROPERTY)).toBe('112px');
    });
    const restoreScrollIntoView = stubScrollIntoView(scrollIntoView);
    try {
      rerenderDialog({ triggers: [makeTrigger()], loading: false });
      const toggle = disclosure('Design triage');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollIntoView.mock.contexts).toEqual([toggle]);
      expect(document.activeElement).toBe(toggle);
    } finally {
      restoreScrollIntoView();
      height.mockRestore();
    }
  });

  it('follows the highlighted row across the open-time status refresh until the user selects a filter', () => {
    const target = makeTrigger({ triggerId: 'tr_a', description: 'Highlighted trigger' });
    const other = makeTrigger({ triggerId: 'tr_b', description: 'Other active' });
    const off = makeTrigger({ triggerId: 'tr_off', enabled: false });
    const scrollIntoView = vi.fn();
    const restore = stubScrollIntoView(scrollIntoView);
    try {
      const { rerenderDialog } = renderDialog({
        triggers: [target, other, off],
        highlightTriggerId: 'tr_a',
      });
      const initiallyHighlighted = disclosure('Highlighted trigger');
      expect(button('Active 2').getAttribute('aria-pressed')).toBe('true');
      expect(initiallyHighlighted.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(initiallyHighlighted);
      expect(scrollIntoView.mock.contexts).toEqual([initiallyHighlighted]);
      scrollIntoView.mockClear();

      button('Close').focus();
      rerenderDialog({ triggers: [{ ...target }, other, off], loading: true });
      expect(document.activeElement).toBe(button('Close'));
      expect(scrollIntoView).not.toHaveBeenCalled();

      const expired = { ...target, enabled: false, disabledReason: 'expired' };
      rerenderDialog({ triggers: [other, expired, off], loading: false });
      const updatedDisclosure = disclosure('Highlighted trigger');
      expect(button('Off 2').getAttribute('aria-pressed')).toBe('true');
      expect(updatedDisclosure.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(updatedDisclosure);
      expect(scrollIntoView.mock.contexts).toEqual([updatedDisclosure]);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

      fireEvent.click(button('Active 1'));
      rerenderDialog({ triggers: [{ ...other }, { ...expired }, { ...off }] });
      expect(button('Active 1').getAttribute('aria-pressed')).toBe('true');
      expect(screen.queryByRole('heading', { name: /^Highlighted trigger/ })).toBeNull();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('reveals a requested row once, preserves search focus on refetch, and hides stale rows on load error', () => {
    const scrollIntoView = vi.fn();
    const restoreScrollIntoView = stubScrollIntoView(scrollIntoView);
    try {
      const first = makeTrigger({ description: 'First' });
      const target = makeTrigger({ triggerId: 'tr_target', description: 'Target', enabled: false });
      const oldOff = makeTrigger({ triggerId: 'tr_old', description: 'Old', enabled: false });
      const { rerenderDialog } = renderDialog({ triggers: [first, oldOff] });
      expect(document.activeElement).toBe(button('Close'));
      const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search triggers' });
      fireEvent.change(search, { target: { value: 'First' } });
      rerenderDialog({ triggers: [first, oldOff], highlightTriggerId: 'tr_target', loading: true });
      expect(screen.queryByText(/is no longer in this room/)).toBeNull();
      rerenderDialog({ triggers: [first, oldOff, target], highlightTriggerId: 'tr_target' });
      const targetToggle = disclosure('Target');
      expect(button('Off 2').getAttribute('aria-pressed')).toBe('true');
      expect(targetToggle.closest('article')?.dataset.highlighted).toBe('true');
      expect(targetToggle.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(targetToggle);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(search.value).toBe('');

      fireEvent.click(targetToggle);
      search.focus();
      fireEvent.change(search, { target: { value: 'Target' } });
      rerenderDialog({
        triggers: [{ ...first }, { ...oldOff }, { ...target }],
        highlightTriggerId: 'tr_target',
      });
      expect(targetToggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(search);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      rerenderDialog({
        triggers: [first, oldOff, target],
        loadFailed: true,
        highlightTriggerId: 'tr_gone',
      });
      expect(screen.getByRole('alert').textContent).toBe("Couldn't load triggers.");
      expect(screen.queryByRole('article')).toBeNull();
      expect(screen.queryByText(/is no longer in this room/)).toBeNull();
      expect(document.activeElement).toBe(button('Close'));
      rerenderDialog({ triggers: [], highlightTriggerId: 'tr_gone' });
      expect(screen.getByText('Trigger tr_gone is no longer in this room.')).toBeTruthy();
      expect(screen.getByText('No triggers in this room.')).toBeTruthy();
    } finally {
      restoreScrollIntoView();
    }
  });
});
