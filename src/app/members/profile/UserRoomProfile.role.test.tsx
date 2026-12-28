import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MINDROOM_SERVER_EVENT } from '../../computer/agentServer';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { UserRoomProfile } from './UserRoomProfile';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
const viewer = vi.hoisted(() => ({ id: '@me:x' }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getUserId: () => viewer.id,
    getSafeUserId: () => viewer.id,
    getUser: () => null,
  }),
}));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: () => ({}),
}));
vi.mock('../../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({ stateEvent: () => false }),
}));
vi.mock('../../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../../matrix/hooks/useIgnoredUsers', () => ({ useIgnoredUsers: () => [] }));
vi.mock('../useMemberPowerTag', () => ({ useGetMemberPowerTag: () => () => undefined }));
vi.mock('../useUserProfile', () => ({ useUserProfile: () => ({}) }));
vi.mock('../../navigation/useRoomSettingsState', () => ({ useOpenRoomSettings: () => vi.fn() }));
vi.mock('../../calls/agent/AgentCallButton', () => ({ AgentCallButton: () => null }));
vi.mock('../../avatars/UserAvatar', () => ({ UserAvatar: () => null }));
vi.mock('./MutualRoomsChip', () => ({
  MutualRoomsChip: () => null,
  useMutualRooms: () => ({ spaces: [], rooms: [], directs: [] }),
}));
vi.mock('./useAgentProfile', () => ({ useAgentProfile: () => ({ status: 'none' }) }));
vi.mock('../../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => ({}) }));
vi.mock('./PowerChip', () => ({ PowerChip: () => null }));
vi.mock('./UserChips', () => ({ ServerChip: () => null, ShareChip: () => null }));
vi.mock('./UserModeration', () => ({ UserModeration: () => null }));

const HELPER = '@mindroom_helper:x';
const QUINN = '@quinn:x';
const ROLE = 'Answers questions about the codebase';
let serial = 0;
let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

const state = (type: string, sender: string, content: Record<string, unknown>) => {
  serial += 1;
  return new MatrixEvent({
    type,
    state_key: sender,
    sender,
    room_id: '!r:x',
    event_id: `$state${serial}`,
    origin_server_ts: serial,
    content,
  });
};

/** A room the helper agent and Quinn joined, each with the server state given. */
const roomWith = async (published: Record<string, Record<string, unknown>>) => {
  const room = new Room(
    '!r:x',
    createClient({ baseUrl: 'http://localhost:1', userId: '@me:x' }),
    '@me:x'
  );
  await room.addLiveEvents(
    [HELPER, QUINN].flatMap((userId) => {
      const own = published[userId];
      return [
        state('m.room.member', userId, {
          membership: 'join',
          displayname: userId === HELPER ? 'Helper' : 'Quinn',
        }),
        ...(own ? [state(MINDROOM_SERVER_EVENT, userId, own)] : []),
      ];
    }),
    { addToState: true }
  );
  return room;
};

/** The card's lines of text, from its heading on, buttons' labels included. */
const cardText = (room: Room, userId: string): string[] => {
  act(() => {
    renderer = create(
      <ClientConfigProvider
        value={{ mindroom: { computers: { apiUrl: 'https://server.example' } } }}
      >
        <DestinationTestProvider navigate={navigate}>
          <UserRoomProfile room={room} userId={userId} onDone={() => undefined} />
        </DestinationTestProvider>
      </ClientConfigProvider>
    );
  });
  return renderer!.root
    .findAll(
      (node) => typeof node.type === 'string' && node.children.every((c) => typeof c === 'string')
    )
    .map((node) => node.children.join(''))
    .filter(Boolean);
};

describe('UserRoomProfile role', () => {
  it('shows the role an agent publishes under its name', async () => {
    const room = await roomWith({ [HELPER]: { api_origin: 'http://localhost:8765', role: ROLE } });
    const text = cardText(room, HELPER);
    // The agent's card keeps its user ID under "More".
    expect(text.slice(0, 3)).toEqual(['Helper', 'Agent', ROLE]);
    // It may wrap, so its lines start under each other in its own direction.
    const roleText = renderer!.root.find(
      (node) => typeof node.type === 'string' && node.children.join('') === ROLE
    );
    expect(roleText.props['data-own-direction']).toBe('block');
  });

  it.each([
    ['https://server.example', '?view=agents&server=https%3A%2F%2Fserver.example'],
    ['https://other.example/', '?view=agents&server=https%3A%2F%2Fother.example'],
    ['https://other.example/path', '?view=agents'],
    [undefined, '?view=agents'],
  ])(
    'opens agent connections with a hint only for a valid published origin (%s)',
    async (claim, query) => {
      navigate.mockClear();
      cardText(await roomWith(claim ? { [HELPER]: { api_origin: claim } } : {}), HELPER);
      const action = renderer!.root.find(
        (node) =>
          node.type === 'button' &&
          node.findAll((child) => child.children.includes('Manage agent connections')).length > 0
      );
      act(() => {
        action.props.onClick();
      });
      expect(navigate).toHaveBeenCalledExactlyOnceWith(`/manage-connections/${query}`);
    }
  );

  it('points More at the section it opens', async () => {
    cardText(await roomWith({ [HELPER]: { role: ROLE } }), HELPER);
    const more = renderer!.root.find(
      (node) => typeof node.type === 'string' && node.props['aria-label'] === 'More'
    );
    expect(more.props['aria-expanded']).toBe(false);
    // A collapsed More points at nothing: its section is not rendered yet.
    expect(more.props['aria-controls']).toBeUndefined();
    act(() => {
      more.props.onClick();
    });
    const section = renderer!.root.find(
      (node) => typeof node.type === 'string' && node.props.id === more.props['aria-controls']
    );
    expect(section.findAll((node) => node.children.includes(HELPER)).length).toBeGreaterThan(0);
  });

  it('shows no role line for an agent of an older runtime, which publishes none', async () => {
    const room = await roomWith({ [HELPER]: { api_origin: 'http://localhost:8765' } });
    const withRole = cardText(await roomWith({ [HELPER]: { role: ROLE } }), HELPER);
    act(() => renderer?.unmount());
    expect(cardText(room, HELPER)).toEqual(withRole.filter((line) => line !== ROLE));
  });

  it('gives an account named like an agent its own card, with Edit Profile', async () => {
    viewer.id = HELPER;
    const text = cardText(await roomWith({ [HELPER]: { role: ROLE } }), HELPER);
    viewer.id = '@me:x';
    expect(text).toContain('Edit Profile');
    expect(text).toContain(HELPER);
    expect(text).not.toContain('Message');
    expect(text).not.toContain('Agent');
  });

  it("leaves a person's card as it was, whatever state the person writes", async () => {
    const plain = cardText(await roomWith({}), QUINN);
    act(() => renderer?.unmount());
    expect(cardText(await roomWith({ [QUINN]: { role: 'Room administrator' } }), QUINN)).toEqual(
      plain
    );
  });
});
