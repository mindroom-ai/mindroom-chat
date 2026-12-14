// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomTriggersDialog } from './RoomTriggersDialog';
import type { RoomTrigger } from './roomTriggersApi';
import * as s from '../schedules/roomSchedules.css';
import * as css from './roomTriggers.css';

const mocks = vi.hoisted(() => ({
  copy: vi.fn(async (_id: string, _button?: Element | null) => true),
}));
vi.mock('../lib/dom', async (original) => ({
  ...(await original<typeof import('../lib/dom')>()),
  copyToClipboard: mocks.copy,
}));

const ROOM_ID = '!design:example.org';
const NOW = Date.now();

const mx = {
  getUserId: () => '@alice:example.org',
  on: vi.fn(),
  removeListener: vi.fn(),
  getRoom: () => ({
    roomId: ROOM_ID,
    name: 'Design',
    getMember: () => null,
    loadMembersIfNeeded: async () => true,
  }),
} as unknown as MatrixClient;

const scriptCheck: NonNullable<RoomTrigger['scriptCheck']> = {
  executingAgent: 'poller',
  pollIntervalSeconds: 300,
  lastRunAt: NOW - 42_000,
  consecutiveErrors: 3,
  autoWakeCount: 0,
  sourceDigest: null,
  lastErrorCode: 'bad_response',
  lastErrorMessage: 'Unexpected result',
};

const makeTrigger = (overrides: Partial<RoomTrigger> = {}): RoomTrigger => ({
  triggerId: 'tr_watch',
  kind: 'room_message',
  relation: 'target',
  description: 'Design triage',
  prompt: 'Summarize new issues in the `design` channel for @alice.',
  agent: null,
  silent: false,
  once: false,
  draftOnly: false,
  reopenOnFire: false,
  sourceId: null,
  scriptCheck: null,
  targetRoomId: ROOM_ID,
  targetThreadId: '$triage-thread',
  threadMode: 'thread',
  enabled: true,
  disabledReason: null,
  pausedReason: null,
  expiresAt: null,
  lastFiredAt: NOW - 5 * 60_000,
  ownerUserId: '@alice:example.org',
  canManage: true,
  ...overrides,
});

const renderDialog = (initialProps: Partial<ComponentProps<typeof RoomTriggersDialog>> = {}) => {
  const defaults: ComponentProps<typeof RoomTriggersDialog> = {
    roomId: ROOM_ID,
    triggers: [makeTrigger()],
    onClose: vi.fn(),
    onOpenThread: vi.fn(),
    onToggleTrigger: vi.fn(async () => undefined),
    onDeleteTrigger: vi.fn(async () => undefined),
    ...initialProps,
  };
  const tree = (props: ComponentProps<typeof RoomTriggersDialog>) => (
    <MatrixClientProvider value={mx}>
      <MemoryRouter>
        <RoomTriggersDialog {...props} />
      </MemoryRouter>
    </MatrixClientProvider>
  );
  const view = render(tree(defaults));
  const rerenderDialog = (next: Partial<ComponentProps<typeof RoomTriggersDialog>>) =>
    view.rerender(tree({ ...defaults, ...next }));
  return { ...view, ...defaults, rerenderDialog };
};

const tab = (name: string) => screen.getByRole('button', { name });
const disclosure = (title: string) =>
  within(screen.getByRole('heading', { name: new RegExp(`^${title}`) })).getByRole('button');

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    const { rerenderDialog, onToggleTrigger } = renderDialog({ triggers: [active, off] });
    expect(tab('Active 1').getAttribute('aria-pressed')).toBe('true');
    const search = screen.getByRole('textbox', { name: 'Search triggers' });
    expect(document.activeElement).not.toBe(search);
    const sticky = search.closest('[data-page-scroll-header]');
    expect(sticky?.contains(tab('Active 1'))).toBe(true);
    expect(sticky?.contains(screen.getByRole('heading', { name: 'Triggers' }))).toBe(true);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    const title = screen.getByText('Design triage');
    expect(title.classList.contains(css.TitleClamped)).toBe(true);
    expect(screen.getByText('Room watch').closest(`.${css.Subtitle}`)?.textContent).toMatch(
      /Room watch.*Last fired/
    );
    expect(screen.queryByRole('region', { name: 'Prompt' })).toBeNull();
    expect(screen.queryByText('On', { exact: true })).toBeNull();

    fireEvent.click(tab('All 2'));
    const offRow = within(disclosure('Release PR').closest('article')!);
    expect(offRow.getByText('Off', { exact: true })).toBeTruthy();
    expect(offRow.getByText('GitHub PR')).toBeTruthy();
    expect(offRow.getByText('PR closed')).toBeTruthy();
    fireEvent.click(tab('Off 1'));
    expect(offRow.queryByText('Off', { exact: true })).toBeNull();
    fireEvent.click(tab('Active 1'));
    fireEvent.click(disclosure('Design triage'));
    fireEvent.click(tab('Disable'));
    expect(onToggleTrigger).toHaveBeenCalledWith('tr_watch', false);
    await screen.findByRole('button', { name: 'Disable' });
    rerenderDialog({ triggers: [{ ...active, enabled: false, disabledReason: 'manual' }, off] });
    expect(screen.queryByRole('group', { name: 'Filter triggers by status' })).toBeNull();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(disclosure('Design triage').getAttribute('aria-expanded')).toBe('true');
    expect(tab('Enable')).toBeTruthy();
  });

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
    fireEvent.click(tab('Show all (1)'));
    expect(disclosure('Archive changes')).toBeTruthy();
    fireEvent.click(tab('Off 1'));
    expect(search.value).toBe('archive');
    fireEvent.click(tab('Active 1'));
    const empty = screen.getByText('No matching triggers').parentElement!;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear search' }));
    expect(search.value).toBe('');
    expect(disclosure('Design triage')).toBeTruthy();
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
    const simple = makeTrigger({ triggerId: 'tr_simple', description: '', prompt: null });
    const { onOpenThread, rerenderDialog } = renderDialog({ triggers: [rich, simple] });
    fireEvent.click(disclosure('Design triage'));
    expect(screen.getByText('Design triage').classList.contains(css.TitleClamped)).toBe(false);
    const promptRegion = screen.getByRole('region', { name: 'Prompt' });
    const paragraph = promptRegion.querySelector('p')!;
    const assertClamp = (clamped: boolean) =>
      expect(paragraph.classList.contains(s.PromptClamped)).toBe(clamped);
    assertClamp(true);
    fireEvent.click(tab('Show full prompt'));
    assertClamp(false);
    fireEvent.click(tab('Show less'));
    assertClamp(true);
    fireEvent.click(tab('Show full prompt'));
    rerenderDialog({ triggers: [{ ...rich, prompt: `${prompt}Include the changelog.` }, simple] });
    assertClamp(true);
    expect(screen.queryByText('Trigger ID')).toBeNull();
    fireEvent.click(tab('Open thread'));
    expect(onOpenThread).toHaveBeenCalledWith('$triage-thread', ROOM_ID);

    const copy = tab('Copy ID');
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
    fireEvent.click(tab('Hide details'));
    expect(details.isConnected).toBe(false);
    fireEvent.click(tab('Show full prompt'));
    fireEvent.click(disclosure('tr_simple'));
    expect(disclosure('Design triage').getAttribute('aria-expanded')).toBe('false');
    expect(promptRegion.isConnected).toBe(false);
    fireEvent.click(disclosure('Design triage'));
    expect(
      screen
        .getByRole('region', { name: 'Prompt' })
        .querySelector('p')
        ?.classList.contains(s.PromptClamped)
    ).toBe(true);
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
    tab('Enable').focus();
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

  it('lets the owner toggle, keep (restoring Delete focus), see inline delete errors in ConfirmBar, and delete (restoring Close focus)', async () => {
    const onToggleTrigger = vi
      .fn<(...args: [string, boolean]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(undefined);
    const onDeleteTrigger = vi
      .fn<(...args: [string]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('delete failed'))
      .mockResolvedValueOnce(undefined);

    const { rerenderDialog } = renderDialog({
      highlightTriggerId: 'tr_watch',
      onToggleTrigger,
      onDeleteTrigger,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Could not update')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(onToggleTrigger).toHaveBeenCalledWith('tr_watch', false));

    const deleteIconBtn = screen.getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteIconBtn);
    const confirmBar = screen.getByRole('group', { name: 'Delete this trigger?' });
    expect(deleteIconBtn.getAttribute('aria-controls')).toBe(confirmBar.id);
    const keepButton = within(confirmBar).getByRole('button', { name: 'Keep' });
    expect(document.activeElement).toBe(keepButton);
    fireEvent.click(keepButton);
    expect(onDeleteTrigger).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(deleteIconBtn);

    // Failed delete shows the alert inside ConfirmBar; retry succeeds.
    fireEvent.click(deleteIconBtn);
    const confirmGroup = screen.getByRole('group', { name: 'Delete this trigger?' });
    const confirmDeleteBtn = within(confirmGroup).getByRole('button', {
      name: 'Delete trigger',
    });
    confirmDeleteBtn.focus();
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() =>
      expect(within(confirmGroup).getByRole('alert').textContent).toContain('Could not delete')
    );
    fireEvent.click(confirmDeleteBtn);
    await waitFor(() => expect(onDeleteTrigger).toHaveBeenCalledTimes(2));

    // Removing the deleted highlighted row moves lost focus back to Close and reflects the settled empty list.
    rerenderDialog({ triggers: [], highlightTriggerId: 'tr_watch' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    expect(document.querySelector('[data-trigger-missing]')?.textContent).toContain('tr_watch');
  });

  it('reveals a requested row once, preserves search focus on refetch, and hides stale rows on load error', () => {
    const scrollIntoView = vi.fn();
    const prev = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
    });
    try {
      const first = makeTrigger({ description: 'First' });
      const target = makeTrigger({ triggerId: 'tr_target', description: 'Target', enabled: false });
      const { rerenderDialog } = renderDialog({ triggers: [first] });
      const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search triggers' });
      fireEvent.change(search, { target: { value: 'First' } });
      rerenderDialog({ triggers: [first], highlightTriggerId: 'tr_target', loading: true });
      expect(document.querySelector('[data-trigger-missing]')).toBeNull();
      rerenderDialog({ triggers: [first, target], highlightTriggerId: 'tr_target' });
      const targetToggle = disclosure('Target');
      expect(tab('Off 1').getAttribute('aria-pressed')).toBe('true');
      expect(targetToggle.closest('article')?.dataset.highlighted).toBe('true');
      expect(targetToggle.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(targetToggle);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(search.value).toBe('');

      fireEvent.click(targetToggle);
      search.focus();
      fireEvent.change(search, { target: { value: 'Target' } });
      rerenderDialog({ triggers: [{ ...first }, { ...target }], highlightTriggerId: 'tr_target' });
      expect(targetToggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(search);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      rerenderDialog({
        triggers: [first, target],
        loadFailed: true,
        highlightTriggerId: 'tr_gone',
      });
      expect(screen.getByRole('alert').textContent).toBe("Couldn't load triggers.");
      expect(screen.queryByRole('article')).toBeNull();
      expect(document.querySelector('[data-trigger-missing]')).toBeNull();
      expect(document.activeElement).toBe(tab('Close'));
      rerenderDialog({ triggers: [], highlightTriggerId: 'tr_gone' });
      expect(document.querySelector('[data-trigger-missing]')?.textContent).toContain('tr_gone');
      expect(screen.getByText('No triggers in this room.')).toBeTruthy();
    } finally {
      if (prev) Object.defineProperty(Element.prototype, 'scrollIntoView', prev);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('keeps focus on busy action buttons with aria-disabled and avoids stealing focus on row updates', async () => {
    let resolveToggle!: () => void;
    let resolveDelete!: () => void;
    const onToggleTrigger = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveToggle = resolve;
        })
    );
    const onDeleteTrigger = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
    );
    const first = makeTrigger({ triggerId: 'tr_watch', description: 'Design triage' });
    const { rerenderDialog } = renderDialog({
      triggers: [first],
      highlightTriggerId: 'tr_watch',
      onToggleTrigger,
      onDeleteTrigger,
    });

    // Open confirm bar first so we also verify Keep and Delete trigger reflect aria-disabled while toggling.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const toggleBtn = screen.getByRole('button', { name: 'Disable' });
    toggleBtn.focus();
    fireEvent.click(toggleBtn);
    expect(document.activeElement).toBe(toggleBtn);
    expect(toggleBtn.hasAttribute('disabled')).toBe(false);
    expect(toggleBtn.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Keep' }).getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.getByRole('button', { name: 'Delete trigger' }).getAttribute('aria-disabled')
    ).toBe('true');
    fireEvent.click(toggleBtn);
    expect(onToggleTrigger).toHaveBeenCalledTimes(1);

    // Updating rows while focus is on a button inside the dialog does not steal focus back to the card.
    rerenderDialog({
      triggers: [first, makeTrigger({ triggerId: 'tr_other', description: 'Other' })],
      highlightTriggerId: 'tr_watch',
    });
    expect(document.activeElement).toBe(toggleBtn);

    resolveToggle();
    await waitFor(() => expect(toggleBtn.getAttribute('aria-disabled')).toBeNull());

    const confirmDeleteBtn = screen.getByRole('button', { name: 'Delete trigger' });
    confirmDeleteBtn.focus();
    fireEvent.click(confirmDeleteBtn);
    expect(document.activeElement).toBe(confirmDeleteBtn);
    expect(confirmDeleteBtn.hasAttribute('disabled')).toBe(false);
    expect(confirmDeleteBtn.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirmDeleteBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(onDeleteTrigger).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Deleting...' })).toBe(confirmDeleteBtn);

    resolveDelete();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull());
  });
});
