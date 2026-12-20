// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import React from 'react';
import { act as actDom, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { ClientEvent, SyncState } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRoomTriggersResponse, type RoomTrigger } from '../../triggers/roomTriggersApi';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { seedSidebarFolds } from '../../../test/utils/sidebarFolds';
import { makeClosedNavCategoriesAtom, makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { ClosedNavCategoriesProvider } from '../../ui/nav/useClosedNavCategories';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import { THREAD_NAV_CATEGORY_ID } from './ThreadNavCategory';
import type { LiveThreadWorkflowRow } from '../../threads/page/liveThreadWorkflow';
import { LiveThreadsDock } from './LiveThreadsDock';
import {
  clearRecentlyOpenedPanelHeightStore,
  getRecentlyOpenedPanelHeightStoreKey,
} from '../../preferences/recentlyOpenedPanelHeight';
import {
  clearThreadSidebarPreferencesStore,
  getThreadSidebarPreferencesStoreKey,
  makeThreadSidebarPreferencesAtom,
} from '../../threads/cross-room/threadSidebarPreferences';

const { MINUTE_NOW, readSignals, roomSignals, triggers, account } = vi.hoisted(() => ({
  // Later than any real clock, so it wins over the time a snooze last renewed.
  MINUTE_NOW: 4_000_000_000_000,
  readSignals: vi.fn<(...args: unknown[]) => unknown>(() => undefined),
  roomSignals: new Map<string, () => void>(),
  triggers: new Map<string, readonly RoomTrigger[]>(),
  account: { userId: '@me:example.org' },
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Button: ({
    before: _before,
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { before?: React.ReactNode }) =>
    React.createElement('button', props, children),
  Icon: () => null,
  Icons: {},
  Text: ({
    as: asElement = 'span',
    children,
    ...props
  }: {
    as?: string;
    children?: React.ReactNode;
  }) => React.createElement(asElement, props, children),
}));
vi.mock('../../ui/nav/NavItem', () => ({
  NavCategory: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) =>
    React.createElement('section', props, children),
  NavLink: Link,
  NavItem: ({ children }: React.HTMLAttributes<HTMLDivElement>) =>
    React.createElement('div', {}, children),
  NavItemContent: ({ children }: React.HTMLAttributes<HTMLDivElement>) =>
    React.createElement('span', {}, children),
}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({
  NavCategoryHeader: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) =>
    React.createElement('header', props, children),
}));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({
  RoomNavCategoryButton: ({
    children,
    closed,
    after: _after,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    closed?: boolean;
    after?: React.ReactNode;
  }) => React.createElement('button', { ...props, 'aria-expanded': !closed }, children),
}));
let syncState: SyncState;
const mx = Object.assign(new EventEmitter(), {
  getSafeUserId: () => account.userId,
  getRoom: (roomId: string) => ({ roomId }),
  getSyncState: () => syncState,
  getSyncStateData: () => ({ fromCache: syncState === SyncState.Prepared }),
});
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/hooks/useIgnoredUsers', () => ({ useIgnoredUsers: () => [] }));
vi.mock('../../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => undefined }));
vi.mock('./ThreadNavItem', () => ({
  ThreadNavItem: ({
    entry,
    rootFallback,
    waitingKind,
  }: Pick<LiveThreadWorkflowRow, 'entry' | 'waitingKind'> & { rootFallback: string }) =>
    React.createElement(
      'div',
      {
        'data-thread-key': entry.key,
        'data-root-fallback': rootFallback,
        'data-waiting': waitingKind,
      },
      entry.summaryText
    ),
}));
vi.mock('./threadNav.css', () => ({
  CategoryHeader: 'CategoryHeader',
  CategoryToggle: 'CategoryToggle',
  HeaderControls: 'HeaderControls',
  CategoryState: 'CategoryState',
  HeaderToggle: 'HeaderToggle',
  SwitchMark: 'SwitchMark',
  GroupToggle: 'GroupToggle',
  GroupCount: 'GroupCount',
  RecentlyOpenedPanel: 'RecentlyOpenedPanel',
  RecentlyOpenedCategory: 'RecentlyOpenedCategory',
  RecentlyOpenedList: 'RecentlyOpenedList',
  RecentlyOpenedListViewport: 'RecentlyOpenedListViewport',
  RecentlyOpenedResizeHandle: 'RecentlyOpenedResizeHandle',
  RecentlyOpenedResizeGrip: 'RecentlyOpenedResizeGrip',
  OutsideLink: 'OutsideLink',
}));
vi.mock('../../threads/cross-room/threadSignalsReader', () => ({
  getThreadSignalsReader: () => ({ read: readSignals }),
  subscribeRoomSignals: (_mx: unknown, roomId: string, change: () => void) => {
    roomSignals.set(roomId, change);
    return () => roomSignals.delete(roomId);
  },
}));
vi.mock('../../triggers/useClientTriggers', () => ({
  useAllRoomTriggers: (enabled: boolean) => (enabled ? triggers : noTriggers),
}));
const noTriggers = new Map();
vi.mock('../../lib/hooks/useMinuteClock', () => ({ useMinuteClock: () => MINUTE_NOW }));

const USER_ID = '@me:example.org';
const OTHER_ID = '@other:example.org';

function CurrentLocation() {
  const { pathname, search } = useLocation();
  return React.createElement('output', { 'data-testid': 'location' }, pathname + search);
}

const makeEntry = (
  roomId: string,
  threadRootId: string,
  lastActivityTs: number,
  isResolved = false
) =>
  ({
    key: getCrossRoomThreadIndexKey(roomId, threadRootId),
    roomId,
    roomName: roomId,
    threadRootId,
    lastActivityTs,
    isInvolved: true,
    isForUser: true,
    isUnread: false,
    isResolved,
    summaryText: threadRootId,
    threadRecord: { status: { isResolved, isStreaming: false } },
  }) as unknown as CrossRoomThreadIndexEntry;

const older = makeEntry('!room:example.org', '$older', MINUTE_NOW - 20);
const newer = makeEntry('!newer-room:example.org', '$newer', MINUTE_NOW - 10);

describe('LiveThreadsDock', () => {
  let renderer: ReactTestRenderer | undefined;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    localStorage.clear();
    account.userId = USER_ID;
    syncState = SyncState.Syncing;
    clearThreadSidebarPreferencesStore(USER_ID);
    clearThreadSidebarPreferencesStore(OTHER_ID);
    clearRecentlyOpenedPanelHeightStore(USER_ID);
    clearRecentlyOpenedPanelHeightStore(OTHER_ID);
    store = createStore();
    seedSidebarFolds(store, USER_ID);
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [older.roomId, newer.roomId] });
    store.set(crossRoomThreadIndexAtom, {
      version: 1,
      bootstrapped: true,
      eventIdToThreadRoots: new Map(),
      entries: new Map([
        [older.key, older],
        [newer.key, newer],
      ]),
    });
  });

  afterEach(() => {
    cleanup();
    if (renderer) act(() => renderer?.unmount());
    renderer = undefined;
    clearThreadSidebarPreferencesStore(USER_ID);
    vi.clearAllMocks();
    vi.useRealTimers();
    readSignals.mockReset();
    triggers.clear();
  });

  const categoryTree = (
    closedCategoriesAtom = makeClosedNavCategoriesAtom(USER_ID),
    spaceId?: string
  ) =>
    React.createElement(
      Provider,
      { store },
      React.createElement(
        ClosedNavCategoriesProvider,
        { value: closedCategoriesAtom },
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/'] },
          React.createElement(LiveThreadsDock, {
            spaceId,
            chromeRef: React.createRef<HTMLElement>(),
          }),
          React.createElement(CurrentLocation)
        )
      )
    );

  const renderCategory = ({ spaceId }: { spaceId?: string } = {}) => {
    const closedCategoriesAtom = makeClosedNavCategoriesAtom(USER_ID);
    act(() => {
      renderer = create(categoryTree(closedCategoriesAtom, spaceId));
    });
    return closedCategoriesAtom;
  };

  it('keeps hint-only rows visible without adopting when the server sync applies', () => {
    syncState = SyncState.Prepared;
    const own = { ...newer, isForUser: false, isInvolved: false, cachedOwnRoot: true };
    store.set(crossRoomThreadIndexAtom, (index) => ({
      ...index,
      entries: new Map([
        [older.key, older],
        [own.key, own],
      ]),
    }));
    renderCategory();
    const fallback = (entry: CrossRoomThreadIndexEntry) =>
      renderer!.root.findByProps({ 'data-thread-key': entry.key }).props['data-root-fallback'];
    expect(fallback(own)).toBe('display');
    expect(fallback(older)).toBe('adopt');
    act(() => {
      syncState = SyncState.Syncing;
      mx.emit(ClientEvent.Sync, syncState, SyncState.Prepared);
    });
    expect(fallback(own)).toBe('none');
    expect(fallback(older)).toBe('adopt');
    act(() =>
      store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
        type: 'SET_INVOLVED_ONLY',
        involvedOnly: false,
      })
    );
    expect(fallback(own)).toBe('adopt');
  });

  it('renders as a peer collapsible nav category in activity order', () => {
    renderCategory();
    const category = renderer!.root.findByProps({ 'data-testid': 'thread-nav-category' });
    expect(
      category
        .findByProps({ 'data-category-id': THREAD_NAV_CATEGORY_ID })
        .findAll(() => true)
        .some((node) => node.children.includes('Live threads'))
    ).toBe(true);
    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([newer.key, older.key]);
  });

  it('collapses exactly like the room category', () => {
    const closedCategoriesAtom = renderCategory();

    act(() => {
      renderer!.root.findByProps({ 'data-category-id': THREAD_NAV_CATEGORY_ID }).props.onClick({
        currentTarget: { getAttribute: () => THREAD_NAV_CATEGORY_ID },
      });
    });

    expect(store.get(closedCategoriesAtom)).toContain(THREAD_NAV_CATEGORY_ID);
    expect(renderer!.root.findAllByProps({ 'data-testid': 'thread-nav-list' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Group' })).toHaveLength(0);
    expect(renderer!.root.findAllByProps({ 'aria-label': 'For me' })).toHaveLength(0);
  });

  const pinOlder = () =>
    store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
      type: 'TOGGLE_PIN',
      threadKey: older.key,
    });

  it('moves a pinned thread above newer activity', () => {
    renderCategory();

    act(pinOlder);

    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([older.key, newer.key]);
  });

  it('hides archived threads and restores their pin preference', () => {
    renderCategory();
    act(pinOlder);
    act(() => store.set(archivedRoomsAtom, new Set([older.roomId])));
    const visibleKeys = () =>
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key']);
    expect(visibleKeys()).toEqual([newer.key]);
    act(() => store.set(archivedRoomsAtom, new Set<string>()));
    expect(visibleKeys()).toEqual([older.key, newer.key]);
  });

  it('does not render threads from direct-message rooms', () => {
    store.set(mDirectAtom, { type: 'UPDATE', rooms: new Set([newer.roomId]) });

    renderCategory();

    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([older.key]);
  });

  it('shows only threads from the active Space, including nested rooms', () => {
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        [older.roomId, new Set(['!nested-space:example.org'])],
        ['!nested-space:example.org', new Set(['!space:example.org'])],
      ]),
    });

    renderCategory({ spaceId: '!space:example.org' });

    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([older.key]);
  });

  it('round-trips the stored layout with Group and lets sections fold independently', () => {
    const resolved = makeEntry(older.roomId, '$resolved', 30, true);
    const working = {
      ...newer,
      threadRecord: {
        ...newer.threadRecord,
        status: { ...newer.threadRecord.status, isStreaming: true },
      },
    };
    store.set(crossRoomThreadIndexAtom, {
      version: 2,
      bootstrapped: true,
      eventIdToThreadRoots: new Map(),
      entries: new Map([
        [older.key, older],
        [working.key, working],
        [resolved.key, resolved],
      ]),
    });
    const key = getThreadSidebarPreferencesStoreKey(USER_ID);
    const saved = () => JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    localStorage.setItem(key, JSON.stringify({ v: 1, layout: 'recent', pinnedThreadKeys: [] }));
    const closedCategoriesAtom = makeClosedNavCategoriesAtom(USER_ID);
    const { container } = render(categoryTree(closedCategoriesAtom));
    const threadKeys = () =>
      Array.from(container.querySelectorAll('[data-thread-key]'), (row) =>
        row.getAttribute('data-thread-key')
      );
    const group = screen.getByRole('button', { name: 'Group' });
    expect(group.getAttribute('aria-pressed')).toBe('false');
    expect(threadKeys()).toEqual([newer.key, older.key]);

    fireEvent.click(group);

    expect(saved()).toMatchObject({ v: 1, layout: 'sections' });
    expect(group.getAttribute('aria-pressed')).toBe('true');
    const workingId = makeNavCategoryId('mindroom', 'threads', 'working');
    const workingHeading = screen.getByRole('button', { name: 'Working · 1' });
    expect(screen.getByRole('button', { name: 'Open · 1' })).toBeTruthy();
    expect(threadKeys()).toEqual([older.key, working.key]);

    fireEvent.click(workingHeading);

    expect(store.get(closedCategoriesAtom)).toContain(workingId);
    expect(workingHeading.getAttribute('aria-expanded')).toBe('false');
    expect(threadKeys()).toEqual([older.key]);

    fireEvent.click(group);

    expect(saved()).toMatchObject({ v: 1, layout: 'recent' });
    expect(group.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Open · 1' })).toBeNull();
    expect(threadKeys()).toEqual([newer.key, older.key]);
  });

  it.each(['recent', 'sections'])('filters the %s layout with For me', (layout) => {
    readSignals.mockImplementation((_room, entry) =>
      (entry as CrossRoomThreadIndexEntry).key === newer.key ? { pendingApproval: {} } : undefined
    );
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([
        [older.key, older],
        [newer.key, { ...newer, isInvolved: false, isForUser: false }],
      ]),
    });
    render(categoryTree());
    const group = screen.getByRole('button', { name: 'Group' });
    const grouped = layout === 'sections';
    if (grouped) fireEvent.click(group);
    const forMe = screen.getByRole('button', { name: 'For me' });

    expect(forMe.getAttribute('aria-pressed')).toBe('true');
    expect(group.getAttribute('aria-pressed')).toBe(String(grouped));
    expect(screen.getByText(older.summaryText).hasAttribute('data-waiting')).toBe(false);
    expect(screen.queryByText(newer.summaryText)).toBeNull();
    if (grouped) expect(screen.getByRole('button', { name: 'Open · 1' })).toBeTruthy();
    fireEvent.click(forMe);
    expect(forMe.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(newer.summaryText).getAttribute('data-waiting')).toBe('approval');
  });

  it('keeps a pinned uninvolved thread visible with For me on', () => {
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([
        [older.key, { ...older, isInvolved: false, isForUser: false }],
        [newer.key, { ...newer, isInvolved: false, isForUser: false }],
      ]),
    });
    store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
      type: 'TOGGLE_PIN',
      threadKey: older.key,
    });
    renderCategory();

    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([older.key]);
  });

  it('keeps an attributed, unpinned thread visible with For me on', () => {
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([
        [older.key, { ...older, isInvolved: false, isForUser: true }],
        [newer.key, { ...newer, isInvolved: false, isForUser: false }],
      ]),
    });
    renderCategory();

    expect(
      renderer!.root
        .findAll((node) => node.props['data-thread-key'])
        .map((node) => node.props['data-thread-key'])
    ).toEqual([older.key]);
  });

  it.each([
    ['Group', 'Group live threads by status'],
    ['For me', 'Only threads you take part in, that an agent posted for you, or that you pinned'],
  ])(
    'shows the %s label and provides the hint without changing its accessible name',
    (name, description) => {
      render(categoryTree());
      const toggle = screen.getByRole('button', { name, description });
      const label = within(toggle).getByText(name, { selector: 'span' });
      expect(label.getAttribute('aria-hidden')).toBe('true');
      expect(label.hidden).toBe(false);
      expect(toggle.title).toBe(description);
      toggle.focus();
      fireEvent.keyUp(toggle, { key: 'Tab' });
      expect(screen.queryByRole('tooltip')).toBeNull();
    }
  );

  it('shows a distinct empty state when the default For me hides every thread', () => {
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([[newer.key, { ...newer, isInvolved: false, isForUser: false }]]),
    });
    renderCategory();

    expect(
      renderer!.root.findAll((node) => node.children.includes('No live threads for you here.'))
    ).not.toHaveLength(0);
  });

  it('leaves resting scheduled threads to All threads', () => {
    store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
      type: 'SET_LAYOUT',
      layout: 'sections',
    });
    const scheduled = {
      ...older,
      threadRecord: {
        ...older.threadRecord,
        status: { ...older.threadRecord.status, scheduledTaskCount: 1 },
      },
    };
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([[scheduled.key, scheduled]]),
    });
    renderCategory();
    expect(renderer!.root.findAll((node) => node.props['data-thread-key'])).toHaveLength(0);
    expect(
      renderer!.root.findAllByProps({ 'data-testid': 'live-threads-resize-handle' })
    ).toHaveLength(0);
  });

  it('stops watching a room with only resolved threads and resumes when one reopens', () => {
    const index = store.get(crossRoomThreadIndexAtom);
    const updateOlder = (isResolved: boolean) => {
      const entry = makeEntry(older.roomId, older.threadRootId, older.lastActivityTs, isResolved);
      store.set(crossRoomThreadIndexAtom, {
        ...index,
        entries: new Map([
          [entry.key, entry],
          [newer.key, newer],
        ]),
      });
    };
    render(categoryTree());
    expect(roomSignals.has(older.roomId)).toBe(true);

    actDom(() => updateOlder(true));
    expect(screen.queryByText(older.summaryText)).toBeNull();
    expect(roomSignals.has(older.roomId)).toBe(false);
    expect(roomSignals.has(newer.roomId)).toBe(true);

    actDom(() => updateOlder(false));
    expect(roomSignals.has(older.roomId)).toBe(true);
    expect(screen.getByText(older.summaryText)).toBeTruthy();
  });

  it('moves a triggered thread immediately on question changes and both expiries', () => {
    vi.useFakeTimers();
    const start = MINUTE_NOW + 1;
    vi.setSystemTime(start);
    const thread = makeEntry(older.roomId, older.threadRootId, start - 1);
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([[thread.key, thread]]),
    });
    triggers.set(
      thread.roomId,
      parseRoomTriggersResponse({
        triggers: [
          triggerRowJson({
            target_room_id: thread.roomId,
            target_thread_id: thread.threadRootId,
            expires_at: start + 1200,
          }),
        ],
      })!
    );
    store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
      type: 'SET_LAYOUT',
      layout: 'sections',
    });
    render(categoryTree());
    expect(screen.queryByText(thread.summaryText)).toBeNull();

    const waitsUntil = start + 700;
    readSignals.mockImplementation((_room, _entry, _user, now) =>
      Number(now) < waitsUntil
        ? { pendingQuestion: { eventId: '$question' }, waitsUntil }
        : undefined
    );
    actDom(() => {
      roomSignals.get(thread.roomId)?.();
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByText(thread.summaryText)).toBeTruthy();
    actDom(() => {
      vi.advanceTimersByTime(550);
    });
    expect(screen.queryByText(thread.summaryText)).toBeNull();
    actDom(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByText(thread.summaryText)).toBeTruthy();
  });

  it('keeps the Open elsewhere link visible when open or collapsed, with reactive counts', () => {
    const focused = '!space:example.org';
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([[older.roomId, new Set([focused])]]),
    });
    const index = store.get(crossRoomThreadIndexAtom);
    const outside = (count: number) =>
      Array.from({ length: count }, (_, number) => {
        const entry = makeEntry(newer.roomId, `$outside-${number}`, MINUTE_NOW - number);
        return number === 0
          ? { ...entry, isForUser: false, isInvolved: false, cachedOwnRoot: true }
          : entry;
      });
    const update = (count: number) =>
      store.set(crossRoomThreadIndexAtom, {
        ...index,
        entries: new Map([older, ...outside(count)].map((entry) => [entry.key, entry])),
      });
    update(60);
    render(categoryTree(makeClosedNavCategoriesAtom(USER_ID), focused));
    const list = screen.getByTestId('thread-nav-list');
    expect(within(list).queryByRole('link')).toBeNull();
    expect(screen.getByRole('link', { name: /^Open elsewhere\s?60$/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Live threads' }));
    expect(screen.getByText('Open: 1 · Working: 0')).toBeTruthy();
    expect(screen.queryByTestId('thread-nav-list')).toBeNull();
    actDom(() => update(1));
    const elsewhere = screen.getByRole('link', { name: /^Open elsewhere\s?1$/ });
    fireEvent.click(elsewhere);
    expect(decodeURIComponent(screen.getByTestId('location').textContent ?? '')).toBe(
      '/!space:example.org/threads?needsYouOutside=1'
    );
  });

  it('resizes by keyboard per account and does not unfold on incoming activity', () => {
    const closed = makeClosedNavCategoriesAtom(USER_ID);
    const reopened = makeClosedNavCategoriesAtom(OTHER_ID);
    const { rerender } = render(categoryTree(closed));
    const handle = screen.getByRole('separator', { name: 'Resize Live threads' });
    expect(handle.getAttribute('aria-valuenow')).toBe('320');
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(localStorage.getItem(getRecentlyOpenedPanelHeightStoreKey(USER_ID))).toBe('336');
    fireEvent.click(screen.getByRole('button', { name: 'Live threads' }));
    const index = store.get(crossRoomThreadIndexAtom);
    actDom(() => {
      const newEntry = makeEntry(newer.roomId, '$incoming', MINUTE_NOW);
      store.set(crossRoomThreadIndexAtom, {
        ...index,
        entries: new Map([...index.entries, [newEntry.key, newEntry]]),
      });
    });
    expect(screen.queryByRole('separator')).toBeNull();
    expect(screen.getByText('Open: 3 · Working: 0')).toBeTruthy();
    account.userId = OTHER_ID;
    actDom(() => seedSidebarFolds(store, OTHER_ID));
    rerender(categoryTree(reopened));
    const otherHandle = screen.getByRole('separator', { name: 'Resize Live threads' });
    expect(otherHandle.getAttribute('aria-valuenow')).toBe('320');
    expect(localStorage.getItem(getRecentlyOpenedPanelHeightStoreKey(OTHER_ID))).toBeNull();
  });

  it('reads the signals of its sections at the minute clock, as Activity does', () => {
    store.set(makeThreadSidebarPreferencesAtom(USER_ID), {
      type: 'SET_LAYOUT',
      layout: 'sections',
    });

    renderCategory();

    expect(readSignals).toHaveBeenCalled();
    expect(readSignals.mock.calls.map((call: unknown[]) => call[3])).toEqual(
      readSignals.mock.calls.map(() => MINUTE_NOW)
    );
  });
});
