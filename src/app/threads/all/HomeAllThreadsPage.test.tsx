// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ClientEvent, SyncState, type MatrixClient, type SyncStateData } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { ThreadScopeRules } from '../../event-store/threads/roomThreadOverviewModel';
import { HomeAllThreadsPage } from './HomeAllThreadsPage';

const data = vi.hoisted(() => ({
  bootstrapped: false,
  threads: 0,
  scope: undefined as ThreadScopeRules | undefined,
}));
vi.mock('./useAllThreadsController', () => ({
  useAllThreadsController: (_scope: unknown, syncPending: boolean) => ({
    isSettled: data.bootstrapped && !syncPending,
    unfilteredThreadCount: data.threads,
    result: { effectiveFilterState: { scope: data.scope } },
  }),
}));
vi.mock('./AllThreadsView', () => ({
  AllThreadsContent: ({ onboardingSlot }: { onboardingSlot: ReactNode }) => (
    <main>All Threads{onboardingSlot}</main>
  ),
}));

afterEach(() => {
  cleanup();
  data.bootstrapped = false;
  data.threads = 0;
  data.scope = undefined;
});

function makeHome() {
  let state = SyncState.Prepared;
  let syncData: SyncStateData = { fromCache: true };
  const events = new EventEmitter();
  const client = Object.assign(events, {
    getSyncState: () => state,
    getSyncStateData: () => syncData,
    getSafeUserId: () => '@tester:example.org',
  }) as unknown as MatrixClient;
  const page = () => (
    <MatrixClientProvider value={client}>
      <HomeAllThreadsPage welcome={<p>Welcome</p>} onboardingSlot={<p>Onboarding</p>} />
    </MatrixClientProvider>
  );
  function sync(next: SyncState, nextData: SyncStateData = {}) {
    const prev = state;
    state = next;
    syncData = nextData;
    act(() => {
      events.emit(ClientEvent.Sync, next, prev, nextData);
    });
  }
  return { page, sync };
}

it('does not show Welcome from the cached sync or during server catch-up or index bootstrap', () => {
  const { page, sync } = makeHome();
  const view = render(page());
  const expectLoading = () => {
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.queryByText('Welcome')).toBeNull();
  };
  expectLoading();
  sync(SyncState.Syncing, { catchingUp: true });
  expectLoading();
  sync(SyncState.Syncing);
  expectLoading();
  data.bootstrapped = true;
  view.rerender(page());
  expect(screen.getByText('Welcome')).toBeTruthy();
});

it('shows inline onboarding once active and does not regress to Welcome on an empty remount', () => {
  const { page, sync } = makeHome();
  const view = render(page());
  data.threads = 1;
  data.bootstrapped = true;
  sync(SyncState.Syncing);
  expect(screen.getByText('Onboarding')).toBeTruthy();
  view.unmount();
  data.threads = 0;
  render(page());
  expect(screen.getByText('Onboarding')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('does not replace away the controls that can clear a persisted scope on an empty cold load', () => {
  data.bootstrapped = true;
  data.scope = { include: ['room:!missing'] };
  const { page, sync } = makeHome();
  render(page());
  sync(SyncState.Syncing);
  expect(screen.getByText('Onboarding')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('keeps the first Welcome visit mounted through a room join and the first question echo', () => {
  data.bootstrapped = true;
  const { page, sync } = makeHome();
  const view = render(page());
  sync(SyncState.Syncing);
  const welcome = screen.getByText('Welcome');

  data.bootstrapped = false;
  view.rerender(page());
  expect(screen.getByText('Welcome')).toBe(welcome);

  data.threads = 1;
  data.bootstrapped = true;
  view.rerender(page());
  expect(screen.getByText('Welcome')).toBe(welcome);
  view.unmount();
  render(page());
  expect(screen.getByText('Onboarding')).toBeTruthy();
});
