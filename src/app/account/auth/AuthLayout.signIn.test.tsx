// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { createStore, Provider } from 'jotai';
import { RouterProvider, createBrowserRouter } from 'react-router-dom';
import type { LoginResponse, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deleteAfterLoginRedirectPath,
  getAfterLoginRedirectPath,
  setAfterLoginRedirectPath,
} from '../../routes/afterLoginRedirectPath';
import { getActiveSession, removeSession } from '../../matrix/session/sessions';
import { followRouterSignalsInNode } from '../../../test/utils/nodeSignalRequests';
import { useAutoDiscoveryInfo } from '../../matrix/hooks/useAutoDiscoveryInfo';
import { DESKTOP_ACCOUNT_LOGIN_PARAM } from '../../lib/desktopBridge';
import { getLoginPath } from '../../routes/pathUtils';
import { LOGIN_PATH } from '../../routes/paths';
import { AuthLayout } from './AuthLayout';
import { liveCaptureAtom } from '../../composer/capture/liveCapture';
import { startLiveVoiceRecording } from '../../composer/voice/startLiveVoiceRecording';
import {
  pendingVoiceSendDraftAtom,
  type PendingVoiceSendContext,
} from '../../composer/roomInputDrafts';
import { useLoginComplete } from './login/loginUtil';

vi.mock('../../ui/styles/Glass.css', () => ({ glassOverBackdrop: 'glass-over-backdrop' }));
const config = vi.hoisted(() => ({
  homeserverList: ['example.org'],
  allowCustomHomeservers: true,
}));
vi.mock('../../config/useClientConfig', () => ({
  useClientConfig: () => config,
  useOptionalClientConfig: () => config,
}));
// The server each discovery asked, in the order asked.
const { discovered } = vi.hoisted(() => ({ discovered: [] as string[] }));
vi.mock('../../matrix/cs-api', async () => ({
  ...(await vi.importActual<typeof import('../../matrix/cs-api')>('../../matrix/cs-api')),
  autoDiscovery: (_fetch: unknown, server: string) => {
    discovered.push(server);
    return Promise.resolve([undefined, { 'm.homeserver': { base_url: 'https://example.org' } }]);
  },
}));

followRouterSignalsInNode();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  }
);

const loginResponse = {
  access_token: 'access',
  device_id: 'DEVICE',
  user_id: '@alice:example.org',
} as LoginResponse;

/** A login page whose sign-in completes on a click, as a password form's does. */
function SignIn() {
  const [response, setResponse] = useState<LoginResponse>();
  useLoginComplete(response && { baseUrl: 'https://example.org', response });
  return (
    <button type="button" onClick={() => setResponse(loginResponse)}>
      sign in
    </button>
  );
}

/** Signs in on the login page of the app's kind of router; returns where it ends up. */
const signIn = async (): Promise<string> => {
  window.history.replaceState(null, '', '/login/example.org/');
  const router = createBrowserRouter([
    { element: <AuthLayout />, children: [{ path: '/login/:server?/', element: <SignIn /> }] },
    { path: '/home/', element: <p>home page</p> },
    { path: '/p/:plugin/:page', element: <p>plugin page</p> },
  ]);
  render(<RouterProvider router={router} />);
  await act(async () => undefined);
  fireEvent.click(screen.getByText('sign in'));
  await act(async () => undefined);
  const { pathname } = router.state.location;
  router.dispose();
  return pathname;
};

afterEach(() => {
  cleanup();
  const session = getActiveSession();
  if (session) removeSession(session.sessionId);
  deleteAfterLoginRedirectPath();
  discovered.length = 0;
  vi.stubGlobal('mindroomDesktop', undefined);
  config.homeserverList = ['example.org'];
  config.allowCustomHomeservers = true;
  window.history.replaceState(null, '', '/');
});

async function renderServerPicker() {
  window.history.replaceState(null, '', getLoginPath('example.org'));
  const router = createBrowserRouter([
    { element: <AuthLayout />, children: [{ path: LOGIN_PATH, element: <p>login page</p> }] },
  ]);
  render(<RouterProvider router={router} />);
  await act(async () => undefined);
  return router;
}

it('switches between the listed servers on a locked deployment', async () => {
  config.allowCustomHomeservers = false;
  config.homeserverList.push('other.example.org');
  const router = await renderServerPicker();
  const trigger = screen.getByRole('button', { name: 'Server' });
  const rects = vi.spyOn(trigger, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  fireEvent.click(trigger);
  expect(screen.getByRole('menuitemradio', { name: 'example.org', checked: true })).toBeTruthy();
  await act(() =>
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'other.example.org' }))
  );
  expect(router.state.location.pathname).toBe(getLoginPath('other.example.org'));
  expect(discovered).toEqual(['example.org', 'other.example.org']);
  rects.mockRestore();
  router.dispose();
});

it.each(['submit', 'blur'] as const)('switches to a typed server on %s', async (action) => {
  config.homeserverList.push('other.example.org');
  const router = await renderServerPicker();
  const input = screen.getByLabelText<HTMLInputElement>('Server');
  expect(input.name).toBe('serverInput');
  expect(input.defaultValue).toBe('example.org');
  expect(input.autocomplete).toBe('off');
  expect(Array.from(input.list?.options ?? [], ({ value }) => value)).toEqual(
    config.homeserverList
  );
  fireEvent.change(input, { target: { value: '  custom.example.org  ' } });
  // The browser's Enter key implicitly submits this single-field form.
  await act(() => (action === 'submit' ? fireEvent.submit(input.form!) : fireEvent.blur(input)));
  expect(router.state.location.pathname).toBe(getLoginPath('custom.example.org'));
  expect(discovered).toEqual(['example.org', 'custom.example.org']);
  router.dispose();
});

// A server entered as a full URL keeps its path as written: `%41` is no `A`, a literal `%2F` no `/`.
describe('the server a sign-in page names', () => {
  it.each([
    'example.org',
    'https://example.org/team/eu',
    'https://example.org/team%2Feu',
    'https://example.org/a%41',
  ])('looks %s up as written', async (server) => {
    window.history.replaceState(null, '', getLoginPath(server));
    const router = createBrowserRouter([
      { element: <AuthLayout />, children: [{ path: LOGIN_PATH, element: <p>login page</p> }] },
    ]);
    render(<RouterProvider router={router} />);
    await act(async () => undefined);
    expect(discovered).toEqual([server]);
    expect(router.state.location.pathname).toBe(getLoginPath(server));
    router.dispose();
  });
});

function ResolvedServer() {
  return <p>{useAutoDiscoveryInfo()['m.homeserver'].base_url}</p>;
}

it.each(['stored move', 'unmatched move', 'locked deployment'])(
  'only bypasses discovery for an authorized desktop route: %s',
  async (mode) => {
    const userId = '@alice:example.org';
    const baseUrl = 'https://delegated.example.org/api';
    const list = vi.fn(async () => ({
      ok: true,
      value: {
        profiles: [
          {
            id: 'secondary',
            moving: { baseUrl, userId: mode === 'unmatched move' ? '@other:example.org' : userId },
          },
        ],
      },
    }));
    vi.stubGlobal('mindroomDesktop', { profiles: { currentId: 'secondary', list } });
    config.allowCustomHomeservers = mode !== 'locked deployment';
    window.history.replaceState(
      null,
      '',
      `${getLoginPath(baseUrl)}?${new URLSearchParams({ [DESKTOP_ACCOUNT_LOGIN_PARAM]: userId })}`
    );
    const router = createBrowserRouter([
      { element: <AuthLayout />, children: [{ path: LOGIN_PATH, element: <ResolvedServer /> }] },
    ]);
    render(<RouterProvider router={router} />);
    if (mode === 'stored move') {
      await screen.findByText(baseUrl);
      expect(discovered).toEqual([]);
      const input = screen.getByLabelText<HTMLInputElement>('Server');
      fireEvent.change(input, { target: { value: 'other.example.org' } });
      await act(() => fireEvent.blur(input));
      expect(discovered).toEqual(['other.example.org']);
      expect(router.state.location.search).toBe('');
    } else {
      await screen.findByText('https://example.org');
      expect(discovered).toEqual([mode === 'locked deployment' ? 'example.org' : baseUrl]);
      if (mode === 'locked deployment') expect(list).not.toHaveBeenCalled();
    }
    router.dispose();
  }
);

describe('signing in on the sign-in pages', () => {
  it('opens the page the person asked for before signing in', async () => {
    setAfterLoginRedirectPath('/p/example/page');
    expect(await signIn()).toBe('/p/example/page');
    expect(screen.getByText('plugin page')).toBeTruthy();
    expect(getAfterLoginRedirectPath()).toBeUndefined();
  });

  it('opens Home when no page was asked for', async () => {
    expect(await signIn()).toBe('/home/');
    expect(screen.getByText('home page')).toBeTruthy();
  });
});

// Add account opens the sign-in pages from the signed-in ones, without a change of session.
// Last in the file: it puts the globals back, the file's own ResizeObserver with them.
it('parks a live voice recording, which no sign-in page shows, as a recovered one', async () => {
  // A recorder as the browser's: stopped, it hands over the audio it still holds, then says so.
  class Recorder extends EventTarget {
    state = 'inactive';

    mimeType = 'audio/webm';

    start() {
      this.state = 'recording';
    }

    stop() {
      this.state = 'inactive';
      this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['voice']) }));
      this.dispatchEvent(new Event('stop'));
    }
  }
  const track = { stop: vi.fn() };
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) },
  });
  const store = createStore();
  const room = { roomId: '!example:example.org', name: 'Example room' } as unknown as Room;
  const context: PendingVoiceSendContext = {
    ownerSessionId: '@alice:example.org',
    roomId: room.roomId,
    room,
    threadId: undefined,
    replyDraft: undefined,
    threadingEnabled: true,
    signalBridgedRoom: false,
  };
  expect(await startLiveVoiceRecording(store, context)).toBe(true);

  window.history.replaceState(null, '', getLoginPath('example.org'));
  const router = createBrowserRouter([
    { element: <AuthLayout />, children: [{ path: LOGIN_PATH, element: <p>login page</p> }] },
  ]);
  render(
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>
  );
  await act(async () => undefined);

  // The microphone is released, and the audio waits for the way back to the signed-in pages.
  expect(track.stop).toHaveBeenCalledOnce();
  expect(store.get(liveCaptureAtom)).toBeUndefined();
  const parked = store.get(pendingVoiceSendDraftAtom);
  expect(parked).toMatchObject({ recovered: true, context });
  expect(parked?.file.size).toBe('voice'.length);
  router.dispose();
  vi.unstubAllGlobals();
});
