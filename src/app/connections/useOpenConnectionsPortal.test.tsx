// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, type IOpenIDToken, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { putSession } from '../matrix/session/sessions';
import { deferred } from '../threads/open/test-utils/deferred';
import { useConnectionsHandoff, useOpenConnectionsPortal } from './useOpenConnectionsPortal';

const first = 'https://backend.example.org';
const second = 'https://second.example.org';
const userId = '@owner:example.org';
const TOKEN: IOpenIDToken = {
  access_token: 'openid-token',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 30,
};
const session = {
  baseUrl: 'https://matrix.example.org',
  userId,
  deviceId: 'FIXTURE',
  accessToken: 'fixture-matrix-token',
};
const issue = vi.fn(async () => TOKEN);
const getRooms = vi.fn<() => unknown[]>(() => []);
const client = {
  clientRunning: true,
  getUserId: () => userId,
  getSafeUserId: () => userId,
  getHomeserverUrl: () => session.baseUrl,
  http: { authedRequest: issue },
  getRooms,
} as unknown as MatrixClient;
const popup = { closed: false, postMessage: vi.fn() };
const versions = vi.fn(async () =>
  Response.json({
    versions: ['v1.11'],
    unstable_features: { 'io.mindroom.openid_audience': true },
  })
);

beforeEach(() => {
  putSession(session);
  vi.useFakeTimers();
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  vi.stubGlobal('fetch', versions);
  popup.closed = false;
});
afterEach(() => {
  cleanup();
  popup.closed = true;
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  issue.mockClear();
  versions.mockClear();
  popup.postMessage.mockClear();
  getRooms.mockReset().mockReturnValue([]);
  localStorage.clear();
});

const ready = () =>
  act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: first,
        source: popup as unknown as Window,
        data: { type: 'mindroom:connections-ready' },
      })
    );
  });
const config = (apiUrl?: string): ClientConfig => ({ mindroom: { computers: { apiUrl } } });
const mount = (initial = config(first), policy?: 'handoff') => {
  const store = createStore();
  let open!: ReturnType<typeof useOpenConnectionsPortal>;
  let handOff!: ReturnType<typeof useConnectionsHandoff>;
  function Harness() {
    open = useOpenConnectionsPortal(policy);
    handOff = useConnectionsHandoff();
    return null;
  }
  const tree = (value: ClientConfig, visiting: boolean) => (
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <ClientConfigProvider value={value} authority={value}>
          {visiting && <Harness />}
        </ClientConfigProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const { rerender } = render(tree(initial, true));
  return {
    open,
    handOff,
    update: (value: ClientConfig) => rerender(tree(value, false)),
    save: (value: string | null) => store.set(getComputerServicePreferenceAtom(userId), value),
  };
};

it('retries a transient failure after leaving the opener, but stops on removal', async () => {
  const tab = mount();
  tab.open(first, { next: '/api/oauth/slack/authorize?connect_token=t' });
  expect(new URL(vi.mocked(window.open).mock.calls[0]![0]!).searchParams.get('next')).toBe(
    '/api/oauth/slack/authorize?connect_token=t'
  );
  tab.update(config(first));
  issue.mockRejectedValueOnce(new TypeError('Offline'));
  await ready();
  expect(popup.postMessage).not.toHaveBeenCalled();
  await ready();
  expect(popup.postMessage).toHaveBeenCalledExactlyOnceWith(
    { type: 'mindroom:connections-openid', openid_token: TOKEN },
    first
  );
  tab.update(config());
  await ready();
  expect(issue).toHaveBeenCalledTimes(2);
  tab.update(config(first));
  await ready();
  expect(issue).toHaveBeenCalledTimes(2);
});

it('drops an in-flight legacy proof when the operator server stops being effective', async () => {
  const tab = mount();
  const proof = deferred<IOpenIDToken>();
  issue.mockReturnValueOnce(proof.promise);
  // The overridden operator server is still eligible for a bound handoff, but not the old proof.
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
  const pending = tab.handOff(first, new AbortController().signal);
  const rejected = expect(pending).rejects.toThrow();
  expect(issue).toHaveBeenCalledTimes(1);
  await act(async () => {
    tab.save(second);
    proof.resolve(TOKEN);
    await rejected;
  });
  expect(submit).not.toHaveBeenCalled();
});

it('keeps binding for a listed server even if later saved, and stops when disabled', async () => {
  const listed = { mindroom: { computers: { trustedApiUrls: [first] } } };
  const tab = mount(listed, 'handoff');
  tab.open(first);
  tab.update(listed);
  tab.save(first);
  versions.mockResolvedValueOnce(Response.json({ versions: ['v1.11'] }));
  await ready();
  expect(versions).toHaveBeenCalledTimes(1);
  expect(issue).not.toHaveBeenCalled();

  tab.save('');
  await ready();
  expect(versions).toHaveBeenCalledTimes(1);
  expect(popup.postMessage).not.toHaveBeenCalled();
});

it('requires binding for a published server and stops if the opener no longer shares its room', async () => {
  const agent = '@mindroom_reader:example.org';
  getRooms.mockReturnValue([
    {
      myUserId: userId,
      getMember: () => null,
      getMyMembership: () => 'join',
      currentState: {
        getStateEvents: () => [
          new MatrixEvent({
            type: 'io.mindroom.server',
            sender: agent,
            state_key: agent,
            content: { api_origin: first },
          }),
        ],
      },
    },
  ]);
  const tab = mount({});
  tab.open(first);
  tab.update({});
  await ready();
  expect(popup.postMessage).toHaveBeenCalledTimes(1);
  expect(versions).toHaveBeenCalledTimes(2);
  getRooms.mockReturnValue([]);
  await ready();
  expect(issue).toHaveBeenCalledTimes(1);
});

it('submits in the same tab only if the attempt and account are current', async () => {
  const tab = mount();
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
  const controller = new AbortController();
  const cancelled = tab.handOff(first, controller.signal);
  controller.abort();
  await cancelled;
  expect(submit).not.toHaveBeenCalled();
  await tab.handOff(first, new AbortController().signal);
  expect(submit).toHaveBeenCalledTimes(1);

  const pending = tab.handOff(first, new AbortController().signal);
  const rejected = expect(pending).rejects.toThrow('Connections account changed');
  act(() => {
    putSession({ ...session, userId: '@other:example.org' });
  });
  await rejected;
  expect(submit).toHaveBeenCalledTimes(1);
});
