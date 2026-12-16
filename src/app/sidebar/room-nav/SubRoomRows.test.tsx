// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  JoinRule,
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { Icon, Icons } from 'folds';
import { RoomIcon } from '../../avatars/RoomAvatar';
import { RoomSummaryLoader } from '../../rooms/RoomSummaryLoader';
import {
  buildSubRoomList,
  makeSubRoomCategoryId,
  nestSubRooms,
  RoomBranch,
  type RoomBranchControl,
  type SubRoomTree,
} from './SubRoomRows';

const parents = (entries: Record<string, string[]>) =>
  new Map(Object.entries(entries).map(([roomId, ids]) => [roomId, new Set(ids)]));

const nest = (
  top: string[],
  shown: string[],
  entries: Record<string, string[]>,
  chatRooms: string[] = []
) => {
  const tree = nestSubRooms(top, shown, parents(entries), new Set(chatRooms));
  return { top: tree.top, children: Object.fromEntries(tree.children) };
};

describe('nestSubRooms', () => {
  it('shows a sub-room under its parent room and not again at top level', () => {
    const rooms = ['!apples', '!bees', '!bees-hives'];

    expect(nest(rooms, rooms, { '!bees-hives': ['!bees'] })).toEqual({
      top: ['!apples', '!bees'],
      children: { '!bees': ['!bees-hives'] },
    });
  });

  it('nests a sub-room of a sub-room under it', () => {
    const rooms = ['!a', '!a-sub', '!a-sub-sub'];

    expect(nest(rooms, rooms, { '!a-sub': ['!a'], '!a-sub-sub': ['!a-sub'] })).toEqual({
      top: ['!a'],
      children: { '!a': ['!a-sub'], '!a-sub': ['!a-sub-sub'] },
    });
  });

  it('shows a sub-room at top level, in its place, while its parent room is not in the section', () => {
    const rooms = ['!sub', '!zebra'];

    expect(nest(rooms, rooms, { '!sub': ['!archived-parent'] })).toEqual({
      top: ['!sub', '!zebra'],
      children: {},
    });
  });

  it("takes a space's sub-rooms from its rooms at any depth, under its own rooms only", () => {
    const own = ['!own'];
    const anyDepth = ['!own', '!own-sub', '!subspace-room', '!subspace-room-sub'];

    expect(
      nest(
        own,
        anyDepth,
        {
          '!own': ['!space'],
          '!own-sub': ['!own'],
          '!subspace-room': ['!subspace'],
          '!subspace-room-sub': ['!subspace-room'],
        },
        ['!own', '!subspace-room']
      )
    ).toEqual({ top: ['!own'], children: { '!own': ['!own-sub'] } });
  });

  it("shows a space's sub-room at top level while the room it sits under is hidden, also when another space lists it", () => {
    const own = ['!own'];
    const anyDepth = ['!archived-own-sub', '!own', '!subspace-room'];

    expect(
      nest(
        own,
        anyDepth,
        {
          '!own': ['!space'],
          '!archived-own-sub': ['!archived-own', '!other-space'],
          '!archived-own': ['!space'],
          '!subspace-room': ['!subspace'],
        },
        ['!archived-own']
      )
    ).toEqual({ top: ['!archived-own-sub', '!own'], children: {} });
  });

  it('keeps a room of the space in its place when it is also a sub-room of a subspace room', () => {
    const own = ['!a', '!b', '!c'];
    const anyDepth = ['!a', '!b', '!c', '!subspace-room'];

    expect(
      nest(own, anyDepth, {
        '!b': ['!space', '!subspace-room'],
        '!subspace-room': ['!subspace'],
      })
    ).toEqual({ top: ['!a', '!b', '!c'], children: {} });
  });

  it('shows a room listed by two rooms of the section once, under the first', () => {
    const rooms = ['!a', '!b', '!shared'];

    expect(nest(rooms, rooms, { '!shared': ['!b', '!a'] })).toEqual({
      top: ['!a', '!b'],
      children: { '!a': ['!shared'] },
    });
  });

  it('keeps rooms that list each other in a loop in the section', () => {
    const rooms = ['!a', '!b'];

    expect(nest(rooms, rooms, { '!a': ['!b'], '!b': ['!a'] })).toEqual({
      top: ['!a'],
      children: { '!a': ['!b'] },
    });
  });
});

describe('SubRoomRows', () => {
  const ME = '@me:example.org';
  const PARENT = '!parent:example.org';
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const child = (stateKey: string, via: string[], parentId = PARENT) =>
    new MatrixEvent({
      type: 'm.space.child',
      state_key: stateKey,
      sender: ME,
      room_id: parentId,
      event_id: `$${stateKey}`,
      content: { via },
    });

  const fixture = () => {
    const mx = new MatrixClient({
      baseUrl: 'https://example.org',
      userId: ME,
      store: new MemoryStore(),
    });
    const room = (roomId: string, membership: string = KnownMembership.Join, space = false) => {
      const made = new Room(roomId, mx, ME);
      if (space) {
        made.currentState.setStateEvents([
          new MatrixEvent({
            type: 'm.room.create',
            state_key: '',
            sender: ME,
            room_id: roomId,
            event_id: `$${roomId}-create`,
            content: { type: 'm.space' },
          }),
        ]);
      }
      made.updateMyMembership(membership);
      mx.store.storeRoom(made);
      return made;
    };
    const parent = room(PARENT);
    const queryClient = new QueryClient();
    const render = (tree: SubRoomTree, folds: string[] = [], selectedRoomId?: string) => {
      const view = (
        <QueryClientProvider client={queryClient}>
          <MatrixClientProvider value={mx}>
            <MemoryRouter>
              <RoomBranch
                parent={parent}
                tree={tree}
                selectedRoomId={selectedRoomId}
                closedCategories={new Set(folds.map(makeSubRoomCategoryId))}
                onCategoryClick={() => undefined}
                renderRow={(shown, inBranch, branch?: RoomBranchControl) => (
                  <div
                    data-room-row={shown.roomId}
                    data-branch={inBranch}
                    data-closed={branch?.closed}
                    data-hidden-rooms={branch?.hiddenDescendantRoomIds.join(',')}
                  />
                )}
                previewPath={(roomId) => `/preview/${roomId}`}
              />
            </MemoryRouter>
          </MatrixClientProvider>
        </QueryClientProvider>
      );
      act(() => {
        if (renderer) renderer.update(view);
        else renderer = create(view);
      });
    };
    return { mx, room, parent, render };
  };
  const marked = (attribute: string) =>
    renderer!.root.findAll((node) => typeof node.type === 'string' && attribute in node.props);
  const ids = (attribute: string) => marked(attribute).map((node) => node.props[attribute]);

  it('draws joined rooms and valid previews as branch children, keeping only preview access and space icons', async () => {
    const { mx, room, parent, render } = fixture();
    room('!joined:example.org', KnownMembership.Join);
    room('!joined-elsewhere:example.org', KnownMembership.Join);
    room('!left:example.org', KnownMembership.Leave);
    room('!space:example.org', KnownMembership.Leave, true);
    parent.currentState.setStateEvents([
      child('!joined:example.org', ['example.org']),
      child('!joined-elsewhere:example.org', ['example.org']),
      child('!left:example.org', ['example.org']),
      child('!public:example.org', ['example.org']),
      child('!unknown:remote.org', ['remote.org']),
      child('!space:example.org', ['example.org']),
      child('!unlisted:example.org', []),
      child('#alias:example.org', ['example.org']),
    ]);
    vi.spyOn(mx, 'getRoomSummary').mockImplementation(async (roomId: string) => ({
      room_id: roomId,
      name: `Name of ${roomId}`,
      num_joined_members: 1,
      world_readable: false,
      join_rule: roomId === '!public:example.org' ? JoinRule.Public : JoinRule.Restricted,
      guest_can_join: false,
      // A listed room the client does not know can turn out to be a space.
      room_type: roomId === '!unknown:remote.org' ? 'm.space' : undefined,
    }));
    const tree = { top: [PARENT], children: new Map([[PARENT, ['!joined:example.org']]]) };

    render(tree);

    const root = renderer!.root;
    expect(ids('data-room-row')).toEqual([PARENT, '!joined:example.org']);
    expect(ids('data-sub-room-to-join')).toEqual([
      '!left:example.org',
      '!public:example.org',
      '!unknown:remote.org',
    ]);
    expect(root.findAllByType('a').map((node) => node.props.href)).toEqual([
      '/preview/!left:example.org?viaServers=example.org',
      '/preview/!public:example.org?viaServers=example.org',
      '/preview/!unknown:remote.org?viaServers=remote.org',
    ]);
    await vi.waitFor(() => {
      expect(root.findAllByType(RoomIcon).map((node) => node.props.space)).toEqual([true]);
      expect(root.findAllByType(Icon).some((node) => node.props.src === Icons.Globe)).toBe(true);
    });

    const previewOnly = { ...tree, children: new Map() };
    render(previewOnly, [PARENT]);
    expect(marked('data-room-row')[0]?.props['data-closed']).toBe(true);
    expect(marked('data-sub-rooms-of')).toHaveLength(0);
    expect(root.findAllByType(RoomSummaryLoader)).toHaveLength(0);

    render(previewOnly, [PARENT], '!unknown:remote.org');
    expect(ids('data-sub-room-to-join')).toEqual(['!unknown:remote.org']);
    expect(root.findByType('a').props['aria-current']).toBe('page');
    expect(root.findAllByType(RoomSummaryLoader)).toHaveLength(1);
  });

  it('folds each depth independently and retains a deep selection without subscribing to it', () => {
    const { room, parent, render } = fixture();
    const branch = room('!child:example.org');
    const leaf = room('!leaf:example.org');
    const sibling = room('!sibling:example.org');
    const rooms = [parent, branch, leaf, sibling];
    const counts = () => rooms.map((item) => item.listenerCount(RoomStateEvent.Events));
    const before = counts();
    const tree = {
      top: [PARENT],
      children: new Map([
        [PARENT, [branch.roomId, sibling.roomId]],
        [branch.roomId, [leaf.roomId]],
      ]),
    };
    render(tree);
    expect(ids('data-sub-rooms-of')).toEqual([PARENT, branch.roomId]);
    expect(counts()).toEqual(before.map((count) => count + 1));

    render(tree, [branch.roomId]);
    expect(ids('data-room-row')).toEqual([PARENT, branch.roomId, sibling.roomId]);
    expect(ids('data-sub-rooms-of')).toEqual([PARENT]);

    const directRow = () => renderer!.root.findByProps({ 'data-room-row': branch.roomId });
    const mounted = directRow();
    render(tree, [PARENT, branch.roomId], branch.roomId);
    expect(directRow() === mounted).toBe(true);
    expect(counts()).toEqual(before.map((count, index) => count + (index === 0 ? 1 : 0)));

    render(tree, [PARENT, branch.roomId], leaf.roomId);
    expect(ids('data-room-row')).toEqual([PARENT, leaf.roomId]);
    expect(marked('data-room-row')[0]?.props['data-hidden-rooms']).toBe(
      `${branch.roomId},${sibling.roomId}`
    );
    expect(marked('data-room-row')[1]?.props).toMatchObject({
      'data-branch': true,
      'data-closed': undefined,
    });
    expect(counts()).toEqual(before.map((count, index) => count + (index === 0 ? 1 : 0)));

    render(tree, [branch.roomId]);
    expect(ids('data-room-row')).toEqual([PARENT, branch.roomId, sibling.roomId]);
  });

  it('keeps a deep selected preview and its via servers without mounting the listing room', () => {
    const { mx, room, render } = fixture();
    const branch = room('!child:example.org');
    const previewId = '!preview:remote.org';
    branch.currentState.setStateEvents([child(previewId, ['remote.org'], branch.roomId)]);
    const readState = vi.spyOn(branch.currentState, 'getStateEvents');
    vi.spyOn(mx, 'getRoomSummary').mockRejectedValue(new Error('No summary'));
    const tree = { top: [PARENT], children: new Map([[PARENT, [branch.roomId]]]) };

    render(tree, [PARENT], branch.roomId);
    expect(readState).not.toHaveBeenCalled();
    render(tree, [PARENT], previewId);
    expect(ids('data-room-row')).toEqual([PARENT]);
    expect(ids('data-sub-room-to-join')).toEqual([previewId]);
    expect(renderer!.root.findByType('a').props.href).toBe(
      `/preview/${previewId}?viaServers=remote.org`
    );
    expect(readState).toHaveBeenCalledWith('m.space.child', previewId);
    // The retained row reads only its listing and the two events needed for parent permissions.
    for (const args of readState.mock.calls) {
      expect([
        ['m.space.child', previewId],
        ['m.room.create', ''],
        ['m.room.power_levels', ''],
      ]).toContainEqual(args);
    }
    expect(branch.listenerCount(RoomStateEvent.Events)).toBe(0);
  });
});

describe('buildSubRoomList', () => {
  it('applies top-room ordering and keeps nested sub-rooms right after their parent', () => {
    const result = buildSubRoomList(
      ['!a', '!b'],
      ['!a', '!a-sub', '!b'],
      parents({ '!a': ['!space'], '!a-sub': ['!a'], '!b': ['!space'] }),
      new Set(['!a']),
      () => ['!b', '!a'],
      false,
      undefined,
      new Set()
    );

    expect(result.listedRoomIds).toEqual(['!b', '!a']);
    expect(result.shownRoomIds).toEqual(['!b', '!a', '!a-sub']);
    expect(Object.fromEntries(result.tree.children)).toEqual({ '!a': ['!a-sub'] });
  });

  it('keeps shownRoomIds full while filtering listedRoomIds to the selected room when collapsed', () => {
    const collapsed = buildSubRoomList(
      ['!a', '!b'],
      ['!a', '!a-sub', '!b'],
      parents({ '!a': ['!space'], '!a-sub': ['!a'], '!b': ['!space'] }),
      new Set(['!a']),
      (top) => [...top],
      true,
      '!a-sub',
      new Set()
    );

    expect(collapsed.shownRoomIds).toEqual(['!a', '!a-sub', '!b']);
    expect(collapsed.listedRoomIds).toEqual(['!a-sub']);
  });
});
