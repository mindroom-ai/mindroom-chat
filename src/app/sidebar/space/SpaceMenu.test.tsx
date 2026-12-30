// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Icon, Icons, type IconSrc } from 'folds';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { useRoomOrders } from '../room-nav/roomOrder';
import { RemoveSpaceListingEntry } from '../../spaces/lobby/HierarchyItemMenu';
import { SpaceMenu } from './SpaceMenu';

vi.unmock('../../ui/glass/GlassPrimitives');
vi.mock('../../notifications/useMarkRoomsRead', () => ({ useMarkRoomsRead: () => markRead }));
vi.mock('../../spaces/lobby/spaceChildren', () => ({ removeSpaceChild }));
const { markRead, removeSpaceChild } = vi.hoisted(() => ({
  markRead: vi.fn(),
  removeSpaceChild: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ME = '@alice:example.org';
const PARENT = '!parent:example.org';
const TARGET = '!target:example.org';
const NESTED = '!nested:example.org';
const SIBLING = '!sibling:example.org';
const LEFT = '!left:example.org';
const item = (name: string | RegExp) => screen.getByRole('menuitem', { name });
const radio = (name: string) => screen.getByRole('menuitemradio', { name });
const showTimesSwitch = () => screen.getByRole('menuitemcheckbox', { name: 'Show activity times' });

function renderMenu(targetMembership = KnownMembership.Join) {
  const client = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    store: new MemoryStore(),
  });
  const syncAccountData = (event: MatrixEvent) => {
    client.store.storeAccountDataEvents([event]);
    client.emit(ClientEvent.AccountData, event, undefined);
  };
  const save = vi.spyOn(client, 'setAccountData').mockImplementation(async (type, content) => {
    syncAccountData(new MatrixEvent({ type, content }));
    return {};
  });
  const setState = (room: Room, type: string, content: Record<string, unknown>) => {
    room.currentState.setStateEvents([
      new MatrixEvent({ state_key: '', room_id: room.roomId, sender: ME, type, content }),
    ]);
  };
  const makeRoom = (roomId: string, name?: string, membership = KnownMembership.Join) => {
    const room = new Room(roomId, client, ME);
    if (name) {
      setState(room, StateEvent.RoomCreate, { type: 'm.space' });
      room.name = name;
    }
    room.updateMyMembership(membership);
    client.store.storeRoom(room);
    client.reEmitter.reEmit(room, [RoomStateEvent.Events]);
    return room;
  };
  const permissions = (room: Room, canAdd: boolean, canInvite: boolean) =>
    setState(room, StateEvent.RoomPowerLevels, {
      users: { [ME]: 0 },
      state_default: canAdd ? 0 : 50,
      invite: canInvite ? 0 : 50,
    });
  const space = makeRoom(TARGET, 'Field Notes', targetMembership);
  const parentSpace = makeRoom(PARENT, 'Operations');
  makeRoom(NESTED, 'Workshop');
  makeRoom(SIBLING, 'Orchard');
  makeRoom(LEFT, 'Cached Space', KnownMembership.Leave);
  makeRoom('!unjoined', undefined, KnownMembership.Leave);
  [space, parentSpace].forEach((room) => permissions(room, true, true));

  const paths = new Map([
    [SIBLING, new Set([PARENT])],
    [TARGET, new Set([PARENT])],
    // The shared subspace can appear under the sibling first, but belongs to both branches.
    [NESTED, new Set([SIBLING, TARGET])],
    [LEFT, new Set([TARGET])],
    ['!direct', new Set([TARGET])],
    ['!shared', new Set([LEFT, NESTED, SIBLING])],
    ['!deep', new Set([NESTED])],
    ['!cached-only', new Set([LEFT])],
    ['!archived', new Set([NESTED])],
    ['!sibling-only', new Set([SIBLING])],
    ['!parent-only', new Set([PARENT])],
    ['!unjoined', new Set([TARGET])],
  ]);
  [...paths.keys()].filter((id) => !client.getRoom(id)).forEach((id) => makeRoom(id));

  const store = createStore();
  store.set(allRoomsAtom, {
    type: 'INITIALIZE',
    rooms: [PARENT, ...paths.keys()].filter(
      (id) => client.getRoom(id)?.getMyMembership() === KnownMembership.Join
    ),
  });
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: paths });
  store.set(archivedRoomsAtom, new Set(['!archived']));
  const dialogs = {
    openAddRooms: vi.fn(),
    openAddSpaces: vi.fn(),
    openInvite: vi.fn(),
    openLeave: vi.fn(),
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    const { pathname } = useLocation();
    const order = useRoomOrders();
    return (
      <>
        <output data-testid="global-show-times">{String(order.showTimes)}</output>
        <output data-testid="location">{pathname}</output>
        {open && (
          <Menu>
            <SpaceMenu
              space={space}
              removeListing={
                parentSpace && (
                  <RemoveSpaceListingEntry
                    parent={parentSpace}
                    roomId={space.roomId}
                    onClose={() => setOpen(false)}
                  />
                )
              }
              dialogs={dialogs}
              onClose={() => setOpen(false)}
              sort={{
                mode: order.modeOf(TARGET),
                hasSavedOrder: order.hasSavedOrder(TARGET),
                onModeChange: (mode) => order.setMode(TARGET, mode),
              }}
            />
          </Menu>
        )}
      </>
    );
  }
  render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  return { client, parentSpace, permissions, save, space, syncAccountData };
}

function expectLeadingIcon(row: HTMLElement, icon: IconSrc, directional = false) {
  const sample = render(<Icon size="100" src={icon} />);
  const leading = row.firstElementChild;
  expect(leading?.innerHTML).toBe(sample.container.firstElementChild?.innerHTML);
  expect(leading?.hasAttribute('data-directional')).toBe(directional);
  expect((leading as SVGElement).style.marginInlineEnd).toBe('0.25rem');
  sample.unmount();
}

describe('SpaceMenu', () => {
  it('keeps exactly five groups in order and aligns the disclosure and switch icons', () => {
    renderMenu();
    const menu = screen.getByRole('menu');
    const groups = [
      ['Mark as Read', 'Space overview'],
      ['Add to space', 'Invite', 'Copy Link'],
      ['Open space to Resume where I left off', 'Sort rooms A to Z', 'Show activity times'],
      ['Pin to Sidebar', 'Space Settings'],
      ['Remove from Operations', 'Leave Space'],
    ];
    expect(menu.children).toHaveLength(9);
    for (const [i, labels] of groups.entries()) {
      const group = menu.children[2 * i];
      expect(group).toBeDefined();
      labels.forEach((label, index) => {
        const row = within(group as HTMLElement).getByRole(
          label === 'Show activity times' ? 'menuitemcheckbox' : 'menuitem',
          { name: label }
        );
        expect(row).toBe(group?.children[index]);
      });
      expect(group?.children).toHaveLength(labels.length);
      if (i < groups.length - 1) expect(menu.children[2 * i + 1]?.children).toHaveLength(0);
    }
    expectLeadingIcon(item('Add to space'), Icons.Plus);
    expectLeadingIcon(item(/^Open space to/), Icons.ArrowGoRight, true);
    expectLeadingIcon(item(/^Sort rooms/), Icons.Sort);
    expectLeadingIcon(showTimesSwitch(), Icons.Clock);
  });

  it('opens only one disclosure at a time and keeps the menu open for global activity times', async () => {
    const { save } = renderMenu();
    const add = item('Add to space');
    fireEvent.click(add);
    expect(
      within(screen.getByRole('group', { name: 'Add to space' })).getAllByRole('menuitem')
    ).toHaveLength(4);
    const opening = item(/^Open space to/);
    fireEvent.click(opening);
    expect(add.getAttribute('aria-expanded')).toBe('false');
    expect(radio('Resume where I left off').getAttribute('aria-checked')).toBe('true');
    const sort = item(/^Sort rooms/);
    fireEvent.click(sort);
    expect(opening.getAttribute('aria-expanded')).toBe('false');
    expect(sort.getAttribute('aria-expanded')).toBe('true');
    await act(async () => fireEvent.click(showTimesSwitch()));
    expect(showTimesSwitch().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('global-show-times').textContent).toBe('true');
    expect(sort.getAttribute('aria-expanded')).toBe('true');
    await act(async () => fireEvent.click(radio('Recent activity')));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(save).toHaveBeenLastCalledWith(AccountDataEvent.MindroomRoomOrder, {
      modes: { [TARGET]: 'recent' },
      showTimes: true,
    });
  });

  it('revokes open Add actions and Invite live without granting Remove from the parent', () => {
    const { client, parentSpace, permissions, space } = renderMenu();
    fireEvent.click(item('Add to space'));
    expect(item('New Room')).toBeTruthy();
    expect(item('Invite')).toBeTruthy();
    expect(item('Remove from Operations')).toBeTruthy();
    act(() => permissions(space, false, false));
    expect(screen.queryByRole('menuitem', { name: /^(Add to space|New Room|Invite)$/ })).toBeNull();
    expect(item('Remove from Operations')).toBeTruthy();
    act(() => {
      permissions(parentSpace, false, true);
      permissions(space, true, true);
    });
    expect(screen.queryByRole('menuitem', { name: 'Remove from Operations' })).toBeNull();
    expect(item('Add to space')).toBeTruthy();
    expect(item('Invite')).toBeTruthy();
    expect(removeSpaceChild).not.toHaveBeenCalled();
    act(() => permissions(parentSpace, true, false));
    fireEvent.click(item('Remove from Operations'));
    expect(removeSpaceChild).toHaveBeenCalledExactlyOnceWith(client, PARENT, TARGET);
  });

  it('marks only visible rooms reachable by a joined path, including shared rooms', () => {
    renderMenu();
    fireEvent.click(item('Mark as Read'));
    expect(markRead).toHaveBeenCalledExactlyOnceWith(['!direct', '!shared', '!deep']);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not mark any rooms in a space the user has left', () => {
    renderMenu(KnownMembership.Leave);
    const markAsRead = item('Mark as Read');
    expect(markAsRead.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(markAsRead);
    expect(markRead).not.toHaveBeenCalled();
  });

  it.each([false, true])('toggles the live pin state (initially pinned: %s)', async (pinned) => {
    const { save, syncAccountData } = renderMenu();
    if (pinned) {
      act(() => {
        syncAccountData(
          new MatrixEvent({ type: AccountDataEvent.MindroomSpaces, content: { sidebar: [TARGET] } })
        );
      });
    }
    await act(async () => fireEvent.click(item(pinned ? 'Unpin from Sidebar' : 'Pin to Sidebar')));
    expect(save).toHaveBeenLastCalledWith(AccountDataEvent.MindroomSpaces, {
      sidebar: pinned ? [] : [TARGET],
    });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the space overview directly', () => {
    renderMenu();
    fireEvent.click(item('Space overview'));
    expect(screen.getByTestId('location').textContent).toBe('/!target%3Aexample.org/lobby');
  });
});
