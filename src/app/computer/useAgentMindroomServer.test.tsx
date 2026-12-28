// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfigAuthority } from '../config/useClientConfig';
import { matrixPeerKey } from '../lib/mindroomHttp';
import type { AgentServer } from './agentServer';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { disposeMindroomTransports } from './mindroomTransportLifecycle';
import { useAgentMindroomServer } from './useAgentMindroomServer';

const VIEWER = '@alice:example.org';
const AGENT = '@mindroom_helper:example.org';
const OTHER_AGENT = '@mindroom_other:example.org';
const PUBLISHED = 'https://published.example.org';
const OTHER_PUBLISHED = 'https://other-agent.example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const PERSONAL = 'https://personal.example.org';
const LOOPBACK = 'http://127.0.0.1:8765';

const state = vi.hoisted((): { bindsTokens: boolean | undefined; servers: AgentServer[] } => ({
  bindsTokens: true,
  servers: [],
}));

const ROOM = vi.hoisted(() => ({
  roomId: '!room:example.org',
  getMyMembership: () => 'join',
  getMember: (userId: string) => (userId === AGENT ? { membership: 'join' } : null),
}));

vi.mock('./useAgentServers', () => ({
  useOpenIdBindingState: () =>
    state.bindsTokens === undefined ? 'pending' : state.bindsTokens ? 'bound' : 'unbound',
  useOpenIdBinding: () => state.bindsTokens,
  useRoomAgentServers: (room: unknown) => (room === ROOM ? state.servers : []),
  roomAgentServers: (room: unknown) => (room === ROOM ? state.servers : []),
}));

const publishedServer = (agentUserId: string, apiUrl: string, ts = 1): AgentServer => ({
  agentUserId,
  apiUrl,
  computer: false,
  ts,
});

const advertisedServer = (apiUrl?: string): AgentServer => ({
  agentUserId: AGENT,
  apiUrl,
  matrixHttp: { v: 1 },
  ts: 1,
});

type ComputersConfig = { apiUrl?: string; trustedApiUrls?: string[] };

const clients: MatrixClient[] = [];
afterEach(() => clients.splice(0).forEach(disposeMindroomTransports));

const resolve = (
  computers?: ComputersConfig,
  preference: string | null = null,
  trust?: 'chosen' | 'room',
  authority: ClientConfigAuthority = { mindroom: { computers } },
  senderHttpsOnly?: boolean
) => {
  const store = createStore();
  store.set(getComputerServicePreferenceAtom(VIEWER), preference);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <ClientConfigProvider value={{ mindroom: { computers } }} authority={authority}>
        {children}
      </ClientConfigProvider>
    </Provider>
  );
  const mx = {
    getUserId: () => VIEWER,
    getRoom: (roomId: string) => (roomId === ROOM.roomId ? ROOM : null),
  } as unknown as MatrixClient;
  clients.push(mx);
  return renderHook(
    () => useAgentMindroomServer(mx, ROOM.roomId, AGENT, { trust, senderHttpsOnly }),
    {
      wrapper,
    }
  ).result.current;
};

beforeEach(() => {
  localStorage.clear();
  state.bindsTokens = true;
  state.servers = [];
});

describe('useAgentMindroomServer', () => {
  describe("trust: 'room'", () => {
    it.each([null, ''])(
      'discovers only the target agent server automatically with preference %j',
      (preference) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        state.servers = [
          publishedServer(OTHER_AGENT, OTHER_PUBLISHED, 2),
          publishedServer(AGENT, PUBLISHED, 1),
        ];
        expect(resolve({ apiUrl: '' }, preference, 'room')).toMatchObject({
          apiUrl: PUBLISHED,
          pending: false,
        });

        state.servers = [publishedServer(OTHER_AGENT, OTHER_PUBLISHED, 2)];
        expect(resolve({ apiUrl: '' }, preference, 'room')).toMatchObject({
          apiUrl: undefined,
          pending: false,
        });
        warn.mockRestore();
      }
    );

    it('keeps the original agent as the Matrix target when an HTTPS-only read has only HTTP', () => {
      state.servers = [
        publishedServer(OTHER_AGENT, OTHER_PUBLISHED, 2),
        advertisedServer(LOOPBACK),
      ];
      const resolved = resolve({ apiUrl: LOOPBACK }, null, 'room', undefined, true);
      expect(resolved.apiUrl).toBeUndefined();
      expect(resolved.transport).toMatchObject({
        directOrigin: undefined,
        hasMatrix: true,
        key: matrixPeerKey(ROOM.roomId, AGENT),
      });
    });

    it('keeps trusted sender HTTPS for a secure read when Matrix is also advertised', () => {
      state.servers = [advertisedServer(PUBLISHED)];
      const computers = { apiUrl: DEPLOYMENT, trustedApiUrls: [PUBLISHED] };
      expect(resolve(computers, null, 'room', undefined, true).transport).toMatchObject({
        directOrigin: PUBLISHED,
        hasMatrix: true,
      });

      state.bindsTokens = false;
      expect(resolve(computers, null, 'room', undefined, true).transport).toMatchObject({
        directOrigin: undefined,
        hasMatrix: true,
        key: matrixPeerKey(ROOM.roomId, AGENT),
      });
    });

    it('honours a configured trust list and personal override without configured fallback', () => {
      state.servers = [publishedServer(AGENT, DEPLOYMENT)];
      expect(resolve({ apiUrl: DEPLOYMENT }, null, 'room')).toMatchObject({
        apiUrl: DEPLOYMENT,
        pending: false,
      });

      state.servers = [publishedServer(AGENT, PUBLISHED)];
      expect(
        resolve({ apiUrl: DEPLOYMENT, trustedApiUrls: [PUBLISHED] }, null, 'room')
      ).toMatchObject({
        apiUrl: PUBLISHED,
        pending: false,
      });
      expect(resolve({ trustedApiUrls: [PUBLISHED] }, null, 'room').apiUrl).toBe(PUBLISHED);
      expect(resolve({ apiUrl: DEPLOYMENT }, PUBLISHED, 'room').apiUrl).toBe(PUBLISHED);
      expect(resolve({ trustedApiUrls: [] }, PUBLISHED, 'room').apiUrl).toBe(PUBLISHED);

      // Untrusted published servers return undefined instead of falling back to configured.
      expect(resolve({ apiUrl: DEPLOYMENT }, null, 'room')).toMatchObject({
        apiUrl: undefined,
        pending: false,
      });
      expect(
        resolve({ apiUrl: DEPLOYMENT, trustedApiUrls: [OTHER_PUBLISHED] }, null, 'room').apiUrl
      ).toBeUndefined();
      expect(resolve({ trustedApiUrls: [] }, null, 'room').apiUrl).toBeUndefined();
    });

    it('falls back to configured or personal when unpublished or tokens are unbound', () => {
      state.servers = [publishedServer(OTHER_AGENT, OTHER_PUBLISHED)];
      expect(resolve({ apiUrl: DEPLOYMENT }, PERSONAL, 'room')).toMatchObject({
        apiUrl: DEPLOYMENT,
        pending: false,
      });
      expect(resolve({ apiUrl: '' }, PERSONAL, 'room')).toMatchObject({
        apiUrl: PERSONAL,
        pending: false,
      });
      expect(resolve({ apiUrl: '' }, '', 'room')).toMatchObject({
        apiUrl: undefined,
        pending: false,
      });

      state.servers = [publishedServer(AGENT, PUBLISHED)];
      state.bindsTokens = false;
      expect(resolve({ apiUrl: DEPLOYMENT }, null, 'room')).toMatchObject({
        apiUrl: DEPLOYMENT,
        pending: false,
        transport: {
          directOrigin: DEPLOYMENT,
          hasMatrix: true,
        },
      });
      expect(resolve({ apiUrl: '' }, PERSONAL, 'room')).toMatchObject({
        apiUrl: PERSONAL,
        pending: false,
        transport: {
          directOrigin: PERSONAL,
          hasMatrix: true,
        },
      });
      expect(resolve({ trustedApiUrls: [PUBLISHED] }, null, 'room')).toMatchObject({
        apiUrl: undefined,
        transport: {
          directOrigin: undefined,
          hasMatrix: true,
        },
      });
    });

    it('reports pending while the homeserver answer on binding tokens is still out', () => {
      state.bindsTokens = undefined;
      state.servers = [publishedServer(AGENT, PUBLISHED)];
      expect(resolve({ apiUrl: '' }, null, 'room')).toMatchObject({
        apiUrl: undefined,
        pending: true,
      });
      expect(resolve({ apiUrl: DEPLOYMENT }, null, 'room')).toMatchObject({
        apiUrl: DEPLOYMENT,
        pending: true,
      });
    });
  });

  describe("default trust ('chosen')", () => {
    it.each([PUBLISHED, LOOPBACK, 'http://localhost:8765', 'http://[::1]:8765'])(
      'uses the published origin %s directly once saved, even when Matrix HTTP is advertised',
      (origin) => {
        state.servers = [advertisedServer(origin)];
        expect(resolve({ apiUrl: '' }, origin)).toMatchObject({
          apiUrl: origin,
          transport: undefined,
          pending: false,
        });
      }
    );

    it.each(['http://published.example.org', 'http://192.168.1.50:8765', 'http://[fd12::1]:8765'])(
      'rejects non-loopback HTTP even when configured or explicitly trusted: %s',
      (origin) => {
        expect(resolve({ apiUrl: origin }, null, 'chosen')).toMatchObject({
          apiUrl: undefined,
          transport: undefined,
        });
        state.servers = [advertisedServer(origin)];
        expect(resolve({ trustedApiUrls: [origin] }, origin, 'chosen')).toMatchObject({
          apiUrl: undefined,
          transport: undefined,
        });
      }
    );

    it.each([PUBLISHED, LOOPBACK])('rejects the unchosen published origin %s', (origin) => {
      state.servers = [advertisedServer(origin)];
      for (const preference of [null, '', PERSONAL]) {
        expect(resolve({ apiUrl: '' }, preference)).toMatchObject({
          apiUrl: undefined,
          transport: undefined,
          pending: false,
        });
      }
    });

    it('does not offer Matrix HTTP when the agent advertises no direct origin', () => {
      state.servers = [advertisedServer()];
      expect(resolve()).toMatchObject({
        apiUrl: undefined,
        transport: undefined,
        pending: false,
      });
    });
  });
});

it('honours a fresh revocation even when a routing change keeps displaying the cached config', () => {
  state.servers = [advertisedServer(PUBLISHED)];
  const shown = { apiUrl: PUBLISHED };
  expect(resolve(shown).isCurrentOrigin(PUBLISHED)).toBe(true);
  const fresh = { hashRouter: { enabled: true } };
  const chosen = resolve(shown, null, 'chosen', fresh);
  expect(chosen.apiUrl).toBeUndefined();
  expect(chosen.isCurrentOrigin(PUBLISHED)).toBe(false);
  expect(resolve(shown, PUBLISHED, 'chosen', fresh).isCurrentOrigin(PUBLISHED)).toBe(true);
  expect(resolve(shown, null, 'room', fresh).apiUrl).toBe(PUBLISHED);
});

it('keeps the cached deployment selection pending rather than switching to a different preference', () => {
  const result = resolve({ apiUrl: DEPLOYMENT }, PERSONAL, 'chosen', 'pending');
  expect(result.pending).toBe(true);
  expect(result.apiUrl).toBeUndefined();
  expect(result.isCurrentOrigin(DEPLOYMENT)).toBe(false);
  expect(result.isCurrentOrigin(PERSONAL)).toBe(false);
});
