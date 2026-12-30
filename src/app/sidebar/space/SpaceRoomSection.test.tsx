import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, atom, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import type { RoomToParents } from '../../matrix/types/room';
import { StateEvent } from '../../matrix/types/room';
import { matchesEnum } from '../../lib/matchesEnum';
import { findSelectedDescendantSection } from '../../spaces/spaceSectionTree';
import type { ClosedNavCategoriesAtom } from '../../ui/nav/closedNavCategories';
import { ClosedNavCategoriesProvider } from '../../ui/nav/useClosedNavCategories';
import { useSpaceRoomSections } from './SpaceRoomSection';

type RoomFixture = { name: string; space?: boolean; lastActive?: number };

const makeRoom = (roomId: string, entry: RoomFixture) => ({
  roomId,
  name: entry.name,
  isSpaceRoom: () => Boolean(entry.space),
  getMyMembership: () => 'join',
  getLastActiveTimestamp: () => entry.lastActive ?? 0,
  getThreads: () => [],
  getLiveTimeline: () => ({
    getEvents: () => [],
    getState: () => ({
      getStateEvents: (type: string) =>
        matchesEnum(type, StateEvent.RoomCreate)
          ? {
              getContent: () => (entry.space ? { type: 'm.space' } : {}),
              getSender: () => '@alice:example.org',
            }
          : undefined,
    }),
  }),
});

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

const renderSections = (
  rooms: Record<string, RoomFixture>,
  parentsByRoom: Record<string, string[]>,
  accountData: Record<string, unknown> = {},
  selectedRoomId?: string
) => {
  const type = 'io.mindroom.room_order';
  let event = new MatrixEvent({ type, content: accountData });
  const setAccountData = vi.fn(async (eventType: string, content: Record<string, unknown>) => {
    event = new MatrixEvent({ type: eventType, content });
    return {};
  });
  const roomMap = new Map(Object.entries(rooms).map(([id, entry]) => [id, makeRoom(id, entry)]));
  const client = {
    getSafeUserId: () => '@alice:example.org',
    getRoom: (roomId: string) => roomMap.get(roomId) ?? null,
    getAccountData: (eventType: string) => (eventType === type ? event : undefined),
    setAccountData,
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as MatrixClient;

  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: Object.keys(rooms) });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
  const parents: RoomToParents = new Map(
    Object.entries(parentsByRoom).map(([id, list]) => [id, new Set(list)])
  );
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: parents, chatRooms: [] });
  const closedCategories = atom(new Set<string>());
  const closedCategoriesAtom: ClosedNavCategoriesAtom = atom(
    (get) => get(closedCategories),
    () => {}
  );

  const result = {} as { latest: ReturnType<typeof useSpaceRoomSections> };
  const Harness = () => {
    result.latest = useSpaceRoomSections('!root', selectedRoomId);
    return null;
  };

  act(() => {
    renderer = create(
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <ClosedNavCategoriesProvider value={closedCategoriesAtom}>
            <Harness />
          </ClosedNavCategoriesProvider>
        </MatrixClientProvider>
      </Provider>
    );
  });
  return {
    result,
    setAccountData,
    setClosedCategories: (...categoryIds: string[]) =>
      store.set(closedCategories, new Set(categoryIds)),
  };
};

describe('useSpaceRoomSections room in a space and its sub-space', () => {
  it('shows the room in the sub-space only and lets it be dragged back to Rooms', () => {
    const { result } = renderSections(
      {
        '!root': { name: 'Root', space: true },
        '!sub': { name: 'Sub', space: true },
        '!crew': { name: 'Crew', space: true },
        '!lounge': { name: 'Lounge' },
        '!garden': { name: 'Garden' },
        '!workshop': { name: 'Workshop' },
        '!side': { name: 'Side', space: true },
        '!studio': { name: 'Studio' },
      },
      {
        '!sub': ['!root'],
        '!crew': ['!sub'],
        '!lounge': ['!root'],
        '!garden': ['!root', '!sub'],
        '!workshop': ['!root', '!sub', '!crew'],
        '!side': ['!root'],
        '!studio': ['!sub', '!side'],
      }
    );
    const sectionOf = (spaceId: string) =>
      result.latest.sections.find((section) => section.spaceId === spaceId)!;

    expect(sectionOf('!root').orderedTop).toEqual(['!lounge']);
    expect(sectionOf('!sub').orderedTop).toEqual(['!garden', '!studio']);
    expect(result.latest.canMoveRoom('!sub', '!root', '!garden')).toBe(true);
    expect(result.latest.canMoveRoom('!root', '!sub', '!garden')).toBe(false);
    expect(result.latest.canMoveRoom('!root', '!sub', '!lounge')).toBe(true);
    // Sub would still hide Workshop from Rooms, so only the move up to Sub is allowed.
    expect(sectionOf('!crew').orderedTop).toEqual(['!workshop']);
    expect(result.latest.canMoveRoom('!crew', '!root', '!workshop')).toBe(false);
    expect(result.latest.canMoveRoom('!crew', '!sub', '!workshop')).toBe(true);
    // Side would still hide Studio from Rooms after it leaves Sub.
    expect(result.latest.canMoveRoom('!sub', '!root', '!studio')).toBe(false);
    expect(result.latest.canMoveRoom('!sub', '!crew', '!studio')).toBe(true);
  });
});

describe('useSpaceRoomSections inherited Custom snapshot', () => {
  it('freezes inheriting sub-space Recent order on first switch to Custom and keeps parent inheritance', async () => {
    const rooms: Record<string, RoomFixture> = {
      '!root': { name: 'Root', space: true },
      '!sub': { name: 'Sub', space: true },
      '!alder': { name: 'Alder', lastActive: 1000 },
      '!zebra': { name: 'Zebra', lastActive: 5000 },
      '!overridden': { name: 'Overridden', space: true },
      '!oak': { name: 'Oak', lastActive: 2000 },
      '!shadowed': { name: 'Shadowed', space: true },
      '!elm': { name: 'Elm', lastActive: 1000 },
      '!yew': { name: 'Yew', lastActive: 6000 },
      '!savedSub': { name: 'SavedSub', space: true },
      '!cedar': { name: 'Cedar', lastActive: 1000 },
      '!pine': { name: 'Pine', lastActive: 7000 },
    };

    const { result, setAccountData } = renderSections(
      rooms,
      {
        '!sub': ['!root'],
        '!alder': ['!sub'],
        '!zebra': ['!sub'],
        '!overridden': ['!root'],
        '!oak': ['!overridden'],
        '!shadowed': ['!overridden'],
        '!elm': ['!shadowed'],
        '!yew': ['!shadowed'],
        '!savedSub': ['!root'],
        '!cedar': ['!savedSub'],
        '!pine': ['!savedSub'],
      },
      {
        lists: { '!savedSub': ['!pine', '!cedar'] },
        modes: { '!root': 'recent', '!overridden': 'name', '!savedSub': 'inherit' },
      }
    );

    const sectionOf = (spaceId: string) =>
      result.latest.sections.find((section) => section.spaceId === spaceId)!;

    // Root is empty; inheriting !sub shows [Zebra, Alder] in Recent mode.
    expect(sectionOf('!root').orderedTop).toEqual([]);
    expect(sectionOf('!sub').orderedTop).toEqual(['!zebra', '!alder']);
    expect(sectionOf('!sub').sort?.inherit?.overridden).toBe(false);

    // Switching root to Custom freezes !sub's [Zebra, Alder] with mode "inherit" in one write,
    // without touching !overridden, !shadowed (inherits from !overridden), or !savedSub.
    await act(async () => result.latest.sort.onModeChange('manual'));
    expect(setAccountData).toHaveBeenCalledTimes(1);
    expect(setAccountData).toHaveBeenCalledWith('io.mindroom.room_order', {
      lists: { '!savedSub': ['!pine', '!cedar'], '!sub': ['!zebra', '!alder'] },
      modes: {
        '!root': 'manual',
        '!overridden': 'name',
        '!savedSub': 'inherit',
        '!sub': 'inherit',
      },
    });
    expect(sectionOf('!sub').mode).toBe('manual');
    expect(sectionOf('!sub').sort?.inherit?.overridden).toBe(false);
    expect(sectionOf('!sub').orderedTop).toEqual(['!zebra', '!alder']);

    // Switching root back to A to Z and Recent still carries down to !sub.
    await act(async () => result.latest.sort.onModeChange('name'));
    expect(sectionOf('!sub').mode).toBe('name');
    expect(sectionOf('!sub').orderedTop).toEqual(['!alder', '!zebra']);

    await act(async () => result.latest.sort.onModeChange('recent'));
    expect(sectionOf('!sub').mode).toBe('recent');
    expect(sectionOf('!sub').orderedTop).toEqual(['!zebra', '!alder']);

    // Switching root back to Custom restores the preserved [Zebra, Alder] order.
    await act(async () => result.latest.sort.onModeChange('manual'));
    expect(sectionOf('!sub').mode).toBe('manual');
    expect(sectionOf('!sub').orderedTop).toEqual(['!zebra', '!alder']);
  });
});

describe('focused Space subspace order', () => {
  it('preserves the retained active room owner when its siblings are reordered', async () => {
    const { result, setClosedCategories } = renderSections(
      {
        '!root': { name: 'Root', space: true },
        '!parent': { name: 'Parent', space: true },
        '!a': { name: 'A', space: true },
        '!b': { name: 'B', space: true },
        '!shared': { name: 'Shared' },
      },
      {
        '!parent': ['!root'],
        '!a': ['!parent'],
        '!b': ['!parent'],
        '!shared': ['!a', '!b'],
      },
      {},
      '!shared'
    );
    const parent = () =>
      result.latest.sectionTree.find(({ section }) => section.spaceId === '!parent')!;
    const retainedOwner = () => findSelectedDescendantSection(parent().children, '!shared');
    const visibleSiblings = () => parent().children.map(({ section }) => section.spaceId);

    act(() => setClosedCategories(parent().section.categoryId));
    expect(retainedOwner()?.spaceId).toBe('!a');

    act(() => setClosedCategories());
    await act(async () => result.latest.onReorderSubspaces('subspaces:!parent', ['!b', '!a']));
    expect(visibleSiblings()).toEqual(['!b', '!a']);

    act(() => setClosedCategories(parent().section.categoryId));
    expect(retainedOwner()?.spaceId).toBe('!a');
    expect(result.latest.shortcutRoomIds).toEqual(['!shared']);

    act(() => setClosedCategories());
    expect(visibleSiblings()).toEqual(['!b', '!a']);
  });

  it('orders the attached tree and room shortcuts without changing shared subspace ownership', async () => {
    const { result, setAccountData } = renderSections(
      {
        '!root': { name: 'Root', space: true },
        '!a': { name: 'A', space: true },
        '!z': { name: 'Z', space: true },
        '!childA': { name: 'Child A', space: true },
        '!childZ': { name: 'Child Z', space: true },
        '!first': { name: 'First' },
        '!sharedBranch': { name: 'Shared Branch', space: true },
        '!shared': { name: 'Shared' },
        '!one': { name: 'One' },
        '!two': { name: 'Two' },
      },
      {
        '!a': ['!root'],
        '!z': ['!root'],
        '!childA': ['!z'],
        '!childZ': ['!z'],
        '!first': ['!root'],
        '!sharedBranch': ['!a', '!z'],
        '!shared': ['!sharedBranch'],
        '!one': ['!childA'],
        '!two': ['!childZ'],
      },
      {
        lists: {
          'subspaces:!root': ['!z', '!hidden', '!a'],
          'subspaces:!z': ['!childZ', '!childA'],
        },
        modes: { '!root': 'recent' },
      }
    );
    const top = () => result.latest.sectionTree.map((node) => node.section.spaceId);
    expect(top()).toEqual(['!root', '!z', '!a']);
    expect(result.latest.shortcutRoomIds).toEqual(['!first', '!two', '!one', '!shared']);
    expect(result.latest.sectionTree[2]?.children.map((node) => node.section.spaceId)).toEqual([
      '!sharedBranch',
    ]);

    await act(async () => result.latest.onReorderSubspaces('subspaces:!root', ['!a', '!z']));
    expect(top()).toEqual(['!root', '!a', '!z']);
    expect(setAccountData).toHaveBeenCalledExactlyOnceWith('io.mindroom.room_order', {
      lists: { 'subspaces:!root': ['!a', '!hidden', '!z'], 'subspaces:!z': ['!childZ', '!childA'] },
      modes: { '!root': 'recent' },
    });
  });
});
