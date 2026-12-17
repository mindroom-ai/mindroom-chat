// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { disposeMindroomTransports } from './mindroomTransportLifecycle';
import type { OpenIdBindingState } from './useAgentServers';
import { useRoomMindroomServer } from './useRoomMindroomServer';

const VIEWER = '@alice:example.org';
const AGENT = '@mindroom_router:example.org';
const PUBLISHED = 'https://published.example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const OTHER = 'https://other.example.org';

const state = vi.hoisted<{
  binding: OpenIdBindingState | undefined;
  published: string | undefined;
  members: { userId: string; membership: string }[];
}>(() => ({
  // Undefined asks the homeserver, as the app does.
  binding: 'bound',
  published: undefined,
  members: [],
}));

const ROOM = vi.hoisted(() => ({
  roomId: '!room:example.org',
  membersLoaded: () => true,
  getMyMembership: () => 'join',
}));

vi.mock('./useAgentServers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useAgentServers')>();
  return {
    useOpenIdBindingState: () => state.binding ?? actual.useOpenIdBindingState(),
    useRoomAgentServers: (room: unknown) =>
      room === ROOM && state.published
        ? [{ apiUrl: state.published, agentUserId: AGENT, computer: false, ts: 1 }]
        : [],
  };
});
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => state.members }));
// The homeserver binds tokens when a test asks it.
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: async () => true }));

const clients: MatrixClient[] = [];
afterEach(() => clients.splice(0).forEach(disposeMindroomTransports));

const client = () => {
  const mx = {
    getUserId: () => VIEWER,
    getRoom: (roomId: string) => (roomId === ROOM.roomId ? ROOM : null),
  } as unknown as MatrixClient;
  clients.push(mx);
  return mx;
};

const server = (
  preference: string | null,
  deploymentUrl?: string,
  trustedApiUrls?: string[],
  allowDeploymentFallback = true
) => {
  const store = createStore();
  store.set(getComputerServicePreferenceAtom(VIEWER), preference);
  const mx = client();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <ClientConfigProvider
        value={{ mindroom: { computers: { apiUrl: deploymentUrl, trustedApiUrls } } }}
      >
        <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return renderHook(
    () => useRoomMindroomServer(mx, ROOM.roomId, true, { allowDeploymentFallback }),
    {
      wrapper,
    }
  ).result.current;
};

beforeEach(() => {
  localStorage.clear();
  state.binding = 'bound';
  state.published = undefined;
  state.members = [{ userId: AGENT, membership: 'join' }];
});

describe('useRoomMindroomServer', () => {
  it('keeps independent room reads off the bare configured deployment', () => {
    expect(server(null, DEPLOYMENT, [PUBLISHED], false).apiUrl).toBeUndefined();
    state.published = PUBLISHED;
    expect(server(null, DEPLOYMENT, [PUBLISHED], false).apiUrl).toBe(PUBLISHED);
  });

  // This device's choice of server for agents' computers, or computers turned off, never counts:
  // call transcripts and plugin routes need the MindRoom whose router is in the room.
  describe.each([null, 'https://other.example.org', ''])('with the preference %j', (preference) => {
    it("is the room's published server while the homeserver binds tokens to it and it is trusted", () => {
      state.published = PUBLISHED;
      expect(server(preference, DEPLOYMENT, [PUBLISHED])).toMatchObject({
        hasAgent: true,
        apiUrl: PUBLISHED,
        pending: false,
        unavailable: false,
      });
      expect(server(preference, undefined, [PUBLISHED]).apiUrl).toBe(PUBLISHED);
    });

    // Any account on the homeserver named like an agent can publish one.
    it("keeps the deployment's server when the published one is not on the trusted list", () => {
      state.published = PUBLISHED;
      expect(server(preference, DEPLOYMENT)).toMatchObject({
        hasAgent: true,
        apiUrl: DEPLOYMENT,
        pending: false,
        unavailable: false,
      });
      expect(server(preference, DEPLOYMENT, [OTHER]).apiUrl).toBe(DEPLOYMENT);
      expect(server(preference, undefined, [OTHER])).toMatchObject({
        hasAgent: true,
        apiUrl: undefined,
      });
    });

    it('is the published server, unchecked, with neither a configured server nor a list', () => {
      state.published = PUBLISHED;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      expect(server(preference).apiUrl).toBe(PUBLISHED);
      warn.mockRestore();
    });

    it("is the deployment's server when none is published or tokens are not bound", () => {
      expect(server(preference, DEPLOYMENT)).toMatchObject({
        hasAgent: true,
        apiUrl: DEPLOYMENT,
        pending: false,
        unavailable: false,
      });
      state.published = PUBLISHED;
      state.binding = 'unbound';
      expect(server(preference, DEPLOYMENT, [PUBLISHED])).toMatchObject({
        hasAgent: true,
        apiUrl: DEPLOYMENT,
        pending: false,
        unavailable: false,
      });
    });

    it('is none without either, or in a room without a MindRoom agent', () => {
      expect(server(preference).apiUrl).toBeUndefined();
      state.published = PUBLISHED;
      state.members = [{ userId: '@bob:example.org', membership: 'join' }];
      expect(server(preference, DEPLOYMENT)).toMatchObject({ hasAgent: false, apiUrl: undefined });
    });
  });

  it('keeps only a configured direct origin in a joined room when tokens are unbound', () => {
    state.binding = 'unbound';
    state.published = PUBLISHED;
    expect(server(null, DEPLOYMENT, [PUBLISHED]).transport).toMatchObject({
      directOrigin: DEPLOYMENT,
      hasMatrix: true,
    });
    expect(server(null, undefined, [PUBLISHED]).transport).toMatchObject({
      directOrigin: undefined,
      hasMatrix: true,
    });
  });

  it('marks discovery unavailable only when an eligible published server is the only route', () => {
    state.binding = 'unavailable';
    state.published = PUBLISHED;
    expect(server(null, undefined, [PUBLISHED])).toMatchObject({
      hasAgent: true,
      apiUrl: undefined,
      pending: false,
      unavailable: true,
    });
    expect(server(null, undefined, [OTHER]).unavailable).toBe(false);
    expect(server(null, DEPLOYMENT, [PUBLISHED]).unavailable).toBe(false);
  });

  // A plugin that requests on mount sends its first request to the server of its first render.
  it("is the room's published server from a later mount's first render once the homeserver answered", async () => {
    state.binding = undefined;
    state.published = PUBLISHED;
    const mx = client();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider
          value={{ mindroom: { computers: { apiUrl: DEPLOYMENT, trustedApiUrls: [PUBLISHED] } } }}
        >
          {children}
        </ClientConfigProvider>
      </MatrixClientProvider>
    );
    const mount = () => {
      const seen: ReturnType<typeof useRoomMindroomServer>[] = [];
      const { unmount } = renderHook(() => seen.push(useRoomMindroomServer(mx, ROOM.roomId)), {
        wrapper,
      });
      return { seen, unmount };
    };

    // The page's first check is still unanswered on the first render.
    const first = mount();
    expect(first.seen[0]).toMatchObject({
      hasAgent: true,
      apiUrl: DEPLOYMENT,
      pending: true,
      unavailable: false,
    });
    await waitFor(() =>
      expect(first.seen.at(-1)).toMatchObject({
        hasAgent: true,
        apiUrl: PUBLISHED,
        pending: false,
        unavailable: false,
      })
    );
    first.unmount();

    expect(mount().seen[0]).toMatchObject({
      hasAgent: true,
      apiUrl: PUBLISHED,
      pending: false,
      unavailable: false,
    });
  });
});
