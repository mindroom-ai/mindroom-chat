// @vitest-environment jsdom
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { IPowerLevels } from '../matrix/hooks/usePowerLevels';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SpaceAddMenuEntries,
  type SpaceQuickDialogs,
  type SpaceQuickPermissions,
  useSpaceQuickDialogs,
  useSpaceQuickPermissions,
} from './SpaceActions';

const mocks = vi.hoisted(() => {
  const powerLevels: IPowerLevels = {
    state_default: 50,
    invite: 50,
    users: { '@alice:example.org': 0 },
  };
  return {
    openCreateRoom: vi.fn(),
    openCreateSpace: vi.fn(),
    creators: new Set<string>(),
    powerLevels,
    latestLeaveProps: undefined as { onLeft?: () => void; requestClose?: () => void } | undefined,
    latestAddExistingProps: undefined as
      { kind: string; into: string; requestClose: () => void } | undefined,
    latestInviteProps: undefined as { room: Room; requestClose: () => void } | undefined,
  };
});

const mockClient = {
  getUserId: () => '@alice:example.org',
  getRoom: () => null,
} as unknown as MatrixClient;

const makeSpace = (roomId = '!space:example.org', name = 'Field Notes'): Room =>
  ({
    roomId,
    name,
    getCanonicalAlias: () => null,
    currentState: { getStateEvents: () => [] },
    getMembersWithMembership: () => [],
    getLiveTimeline: () => ({ getState: () => null }),
  }) as unknown as Room;

vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mockClient }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => mocks.creators }));
vi.mock('../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: () => mocks.powerLevels,
}));
vi.mock('../navigation/useCreateRoomModal', () => ({
  useOpenCreateRoomModal: () => mocks.openCreateRoom,
}));
vi.mock('../navigation/useCreateSpaceModal', () => ({
  useOpenCreateSpaceModal: () => mocks.openCreateSpace,
}));
vi.mock('../ui/MenuEntry', () => ({
  MenuEntry: ({ label, onSelect }: { label: string; onSelect: () => void }) => (
    <button type="button" data-menu-entry={label} onClick={onSelect}>
      {label}
    </button>
  ),
}));
vi.mock('./AddExistingModal', () => ({
  AddExistingModal: (props: { kind: string; into: string; requestClose: () => void }) => {
    mocks.latestAddExistingProps = props;
    return <div data-dialog={`addExisting:${props.kind}:${props.into}`} />;
  },
}));
vi.mock('../members/invite/InviteUserPrompt', () => ({
  InviteUserPrompt: (props: { room: Room; requestClose: () => void }) => {
    mocks.latestInviteProps = props;
    return <div data-dialog={`invite:${props.room.roomId}`} />;
  },
}));
vi.mock('../rooms/LeaveRoomPrompt', () => ({
  LeaveRoomPrompt: (props: { roomId: string; onLeft: () => void; requestClose: () => void }) => {
    mocks.latestLeaveProps = props;
    return <div data-dialog={`leave:${props.roomId}`} />;
  },
}));

describe('SpaceActions', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    mocks.openCreateRoom.mockReset();
    mocks.openCreateSpace.mockReset();
    mocks.creators = new Set();
    mocks.powerLevels = { state_default: 50, invite: 50, users: { '@alice:example.org': 0 } };
    mocks.latestLeaveProps = undefined;
    mocks.latestAddExistingProps = undefined;
    mocks.latestInviteProps = undefined;
  });

  const render = (element: React.ReactElement) => {
    act(() => {
      renderer = create(element);
    });
    return renderer!;
  };

  it('computes reactive canAdd and canInvite permissions from power levels and creators', () => {
    const space = makeSpace();
    let captured: SpaceQuickPermissions | undefined;
    function Probe() {
      captured = useSpaceQuickPermissions(space);
      return null;
    }

    // Regular member with state_default=50, invite=50 -> neither allowed.
    render(<Probe />);
    expect(captured).toEqual({ canAdd: false, canInvite: false });

    // Member when invite=0 -> canInvite only.
    act(() => renderer!.unmount());
    mocks.powerLevels = { state_default: 50, invite: 0, users: { '@alice:example.org': 0 } };
    render(<Probe />);
    expect(captured).toEqual({ canAdd: false, canInvite: true });

    // Moderator (level 50) -> both allowed.
    act(() => renderer!.unmount());
    mocks.powerLevels = { state_default: 50, invite: 50, users: { '@alice:example.org': 50 } };
    render(<Probe />);
    expect(captured).toEqual({ canAdd: true, canInvite: true });

    // Room v12 creator -> both allowed regardless of power levels.
    act(() => renderer!.unmount());
    mocks.powerLevels = { state_default: 100, invite: 100, users: {} };
    mocks.creators = new Set(['@alice:example.org']);
    render(<Probe />);
    expect(captured).toEqual({ canAdd: true, canInvite: true });
  });

  it('renders 4 add entries normally and 2 entries when roomsOnly is true', () => {
    const onClose = vi.fn();
    const onAddRooms = vi.fn();
    const onAddSpaces = vi.fn();

    render(
      <SpaceAddMenuEntries
        spaceId="!sub:example.org"
        onClose={onClose}
        onAddRooms={onAddRooms}
        onAddSpaces={onAddSpaces}
      />
    );
    const buttons = renderer!.root.findAll((node) => node.type === 'button');
    expect(buttons.map((node) => node.props['data-menu-entry'])).toEqual([
      'New Room',
      'Add Existing Room',
      'New Sub-space',
      'Add Existing Sub-space',
    ]);

    act(() => {
      buttons[0]!.props.onClick();
    });
    expect(mocks.openCreateRoom).toHaveBeenCalledWith('!sub:example.org');
    act(() => {
      buttons[1]!.props.onClick();
    });
    expect(onAddRooms).toHaveBeenCalledTimes(1);
    act(() => {
      buttons[2]!.props.onClick();
    });
    expect(mocks.openCreateSpace).toHaveBeenCalledWith('!sub:example.org');
    act(() => {
      buttons[3]!.props.onClick();
    });
    expect(onAddSpaces).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(4);

    // roomsOnly omits both sub-space entries.
    act(() => renderer!.unmount());
    render(
      <SpaceAddMenuEntries
        spaceId="!root:example.org"
        onClose={onClose}
        onAddRooms={onAddRooms}
        roomsOnly
      />
    );
    const roomOnlyButtons = renderer!.root.findAll((node) => node.type === 'button');
    expect(roomOnlyButtons.map((node) => node.props['data-menu-entry'])).toEqual([
      'New Room',
      'Add Existing Room',
    ]);
  });

  it('opens and closes lazy dialogs cleanly and triggers onLeft when leaving', async () => {
    const space = makeSpace('!field:example.org', 'Field Notes');
    const onLeft = vi.fn();
    let api!: SpaceQuickDialogs;

    function DialogHost() {
      api = useSpaceQuickDialogs(space, { onLeft });
      return <div>{api.dialog}</div>;
    }

    render(<DialogHost />);
    expect(renderer!.root.findAll((node) => 'data-dialog' in node.props)).toHaveLength(0);

    await act(async () => {
      api.openAddRooms();
    });
    expect(
      renderer!.root.find(
        (node) => node.props['data-dialog'] === 'addExisting:rooms:!field:example.org'
      )
    ).toBeDefined();
    act(() => {
      mocks.latestAddExistingProps?.requestClose();
    });
    expect(renderer!.root.findAll((node) => 'data-dialog' in node.props)).toHaveLength(0);

    await act(async () => {
      api.openAddSpaces();
    });
    expect(
      renderer!.root.find(
        (node) => node.props['data-dialog'] === 'addExisting:spaces:!field:example.org'
      )
    ).toBeDefined();

    await act(async () => {
      api.openInvite();
    });
    expect(
      renderer!.root.find((node) => node.props['data-dialog'] === 'invite:!field:example.org')
    ).toBeDefined();

    await act(async () => {
      api.openLeave();
    });
    expect(
      renderer!.root.find((node) => node.props['data-dialog'] === 'leave:!field:example.org')
    ).toBeDefined();

    act(() => {
      mocks.latestLeaveProps?.onLeft?.();
    });
    expect(onLeft).toHaveBeenCalledTimes(1);
    expect(renderer!.root.findAll((node) => 'data-dialog' in node.props)).toHaveLength(0);
  });
});
