// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient, RoomMember } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import type { AgentServer } from './agentServer';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { useRoomComputer } from './useRoomComputer';

const CONFIGURED = 'https://computer.example.org';
const ME = '@ann:example.org';
const OTHER = '@bob:two.example';
const HELPER = '@mindroom_helper:example.org';
const CODER = '@mindroom_coder:example.org';
const QUIET = '@mindroom_quiet:example.org';

const binding = vi.hoisted((): { value: boolean | undefined } => ({ value: true }));
vi.mock('./useAgentServers', () => ({
  useOpenIdBindingState: () =>
    binding.value === undefined ? 'pending' : binding.value ? 'bound' : 'unbound',
  useBindsOpenIdTokens: () => binding.value === true,
}));

const member = (userId: string, membership = 'join') =>
  ({ userId, membership, name: userId.slice(1, userId.indexOf(':')) }) as RoomMember;

// Ann, a person, an invited agent and three joined agents: the helper's and the coder's servers
// have a computer, the quiet one's has none.
const MEMBERS = [
  member(ME),
  member('@bob:example.org'),
  member('@mindroom_invited:example.org', 'invite'),
  member(HELPER),
  member(CODER),
  member(QUIET),
];
const SERVERS: AgentServer[] = [
  { agentUserId: HELPER, apiUrl: 'https://helper.example.org', computer: true, ts: 3 },
  { agentUserId: CODER, apiUrl: 'https://coder.example.org', computer: true, ts: 2 },
  { agentUserId: QUIET, apiUrl: 'https://quiet.example.org', computer: false, ts: 1 },
];

const roomComputer = (
  configured: string | undefined,
  {
    preference = null,
    members = MEMBERS,
    userId = ME,
  }: { preference?: string | null; members?: RoomMember[]; userId?: string } = {}
) => {
  const store = createStore();
  store.set(getComputerServicePreferenceAtom(ME), preference);
  store.set(getComputerServicePreferenceAtom(OTHER), 'https://two.example');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <ClientConfigProvider value={{ mindroom: { computers: { apiUrl: configured } } }}>
        <MatrixClientProvider value={{ getUserId: () => userId } as MatrixClient}>
          {children}
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return renderHook(() => useRoomComputer(members, SERVERS, userId), { wrapper });
};

beforeEach(() => {
  localStorage.clear();
  binding.value = true;
});

describe('useRoomComputer', () => {
  it('gives a configured server every joined agent but one whose MindRoom says it has no computer', () => {
    // The agent that publishes no server at all still runs on the configured one.
    const unpublished = '@mindroom_new:example.org';
    expect(
      roomComputer(CONFIGURED, { members: [...MEMBERS, member(unpublished)] }).result.current
    ).toEqual({
      agents: [
        { userId: HELPER, name: 'mindroom_helper' },
        { userId: CODER, name: 'mindroom_coder' },
        { userId: unpublished, name: 'mindroom_new' },
      ],
      apiUrl: CONFIGURED,
      canDiscoverAgents: true,
      pending: false,
    });
  });

  it('waits only for eligible published computers and settles if binding fails', () => {
    binding.value = undefined;
    const { result, rerender } = roomComputer(undefined);
    expect(result.current).toMatchObject({ agents: [], pending: true });
    expect(roomComputer(undefined, { preference: '' }).result.current.pending).toBe(false);
    expect(roomComputer(CONFIGURED).result.current.pending).toBe(false);
    binding.value = false;
    rerender();
    expect(result.current).toMatchObject({ agents: [], pending: false });
    binding.value = true;
    rerender();
    expect(result.current).toMatchObject({ apiUrl: 'https://helper.example.org', pending: false });
  });

  it('keeps the off setting and chosen URL independent for each account', () => {
    expect(roomComputer(CONFIGURED, { preference: '' }).result.current).toEqual({
      agents: [],
      apiUrl: undefined,
      canDiscoverAgents: false,
      pending: false,
    });
    expect(
      roomComputer(CONFIGURED, {
        preference: '',
        userId: OTHER,
        members: [member('@mindroom_helper:two.example')],
      }).result.current.apiUrl
    ).toBe('https://two.example');
  });
});
