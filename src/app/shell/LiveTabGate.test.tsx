// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { LiveTabGate } from './LiveTabGate';

vi.mock('../matrix/session/sessions', () => ({ getActiveSession: () => ({ sessionId: 'new' }) }));
vi.mock('../navigation/routeSessionGuards', () => ({
  resolveRootRouteRedirect: () => ({ redirectTo: '/desk/../fresh' }),
}));
vi.mock('../account/lifecycle/indexedDbLossRecovery', () => ({
  installIndexedDbLossRecovery: vi.fn(),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({ MindRoomSplashScreen: () => null }));
vi.mock('./liveTab', () => ({
  createLiveTab: (_: LockManager | undefined, __: string, onLive: (id: string) => void) => {
    onLive('old');
    return { subscribe: () => () => undefined, getSnapshot: () => 'live' };
  },
}));

it('restores the route once and mounts the client only after navigation commits', async () => {
  const mounted = vi.fn();
  function Client() {
    const location = useLocation();
    useEffect(() => {
      mounted(location.pathname);
    }, [location]);
    return <output>{location.pathname}</output>;
  }
  render(
    <MemoryRouter initialEntries={['/old-room']}>
      <LiveTabGate sessionId="new">
        <Client />
      </LiveTabGate>
    </MemoryRouter>
  );
  await screen.findByText('/fresh');
  expect(mounted.mock.calls).toEqual([['/fresh']]);
});
