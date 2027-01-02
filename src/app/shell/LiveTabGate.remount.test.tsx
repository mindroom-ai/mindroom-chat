// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { LiveTabGate } from './LiveTabGate';

const { bid } = vi.hoisted(() => ({ bid: vi.fn() }));
vi.mock('./liveTab', () => ({
  createLiveTab: () => ({ subscribe: () => () => undefined, getSnapshot: () => 'paused', bid }),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({ MindRoomSplashScreen: () => null }));
vi.mock('../ui/splash/SplashScreen', () => ({ SplashScreen: () => null }));

it('bids when a visible paused gate remounts after sign-in', () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const show = (session?: string) => (
    <MemoryRouter>{session && <LiveTabGate sessionId={session}>Client</LiveTabGate>}</MemoryRouter>
  );
  const { rerender } = render(show('old'));
  expect(bid).not.toHaveBeenCalled();
  rerender(show('different-active-account'));
  expect(bid).not.toHaveBeenCalled();
  rerender(show());
  rerender(show('new'));
  expect(bid).toHaveBeenCalledOnce();
});
