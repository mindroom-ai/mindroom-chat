// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { leavePage } from '../../boot/inviteFragment';
import { LiveTabGate } from './LiveTabGate';

const { getSnapshot } = vi.hoisted(() => ({ getSnapshot: vi.fn(() => 'paused') }));
vi.mock('../../boot/inviteFragment', () => ({ leavePage: vi.fn() }));
vi.mock('./liveTab', () => ({
  createLiveTab: () => ({ subscribe: () => () => undefined, getSnapshot, bid: vi.fn() }),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({ MindRoomSplashScreen: () => null }));
vi.mock('../ui/splash/SplashScreen', () => ({ SplashScreen: () => null }));

afterEach(cleanup);

it.each(['waiting', 'live'])(
  'leaves the signed-in gate at login when its status is %s',
  async (status) => {
    window.history.replaceState(null, '', '/room');
    getSnapshot.mockReturnValue('paused');
    vi.mocked(leavePage)
      .mockReset()
      .mockImplementation(() => {
        expect(window.location.pathname).toBe('/login');
      });
    const router = createBrowserRouter([
      {
        path: '/room',
        element: <Room />,
      },
      { path: '/login', element: <p>Login</p> },
    ]);
    function Room() {
      const [signedIn, setSignedIn] = useState(true);
      return signedIn ? (
        <>
          <LiveTabGate sessionId="alice">Chat</LiveTabGate>
          <button type="button" onClick={() => setSignedIn(false)}>
            Sign out
          </button>
        </>
      ) : (
        <Navigate to="/login" replace />
      );
    }
    // Swap the protected route for its redirect in the same commit that unmounts the gate.
    const { getByText, findByText } = render(<RouterProvider router={router} />);
    getSnapshot.mockReturnValue(status);
    fireEvent.click(getByText('Sign out'));
    await findByText('Login');
    await waitFor(() => expect(leavePage).toHaveBeenCalledTimes(status === 'live' ? 0 : 1));
    router.dispose();
  }
);
