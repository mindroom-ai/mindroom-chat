// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { type RefObject } from 'react';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { NavigationType, UNSAFE_LocationContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import {
  getRoomThreadFilterStorageKey,
  roomThreadFilterAtomFamily,
} from '../threads/overview/roomThreadFilterState';
import {
  createDefaultThreadFilterState,
  serializeThreadFilterState,
  toggleAgentsOnlyFilter,
  type ThreadFilterState,
} from '../event-store/threads/roomThreadOverviewModel';
import { matchesThreadRecordFilterState } from '../event-store/threads/threadRecordOverview';
import type { ThreadRecord } from '../event-store/threads/types';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import * as interactiveSwipe from '../navigation/interactiveSwipe';
import { SWIPE_PRIORITY } from '../navigation/interactiveSwipe';
import {
  completeLiveSlideHandoff,
  isLiveSlideActive,
  type LiveThreadBackUnder,
  PHONE_PAGE,
  PHONE_STAGE,
  playLiveSlide,
  runLiveHistoryBackSlide,
  skipActiveLiveSlide,
} from '../navigation/phonePageSlide';
import { finishSwipeTransitions } from '../navigation/__tests__/swipeTransitions';
import { createSessionId } from '../matrix/session/sessions';
import * as historyStack from '../routes/historyStack';
import { getSpaceRoomPath, withSearchParam } from '../routes/pathUtils';
import {
  SpaceUnderLayerContext,
  type SpaceUnderLayerContextValue,
} from '../spaces/spaceUnderLayerContext';
import {
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  withPreviousThreads,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  AllThreadsUnderLayerContext,
  type useAllThreadsUnderLayer,
} from '../threads/all/allThreadsUnderLayerContext';
import { useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { useEdgeSwipeForward } from '../navigation/useEdgeSwipeForward';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import {
  isAllThreadsEventRemoved,
  loadLatestCachedThreadEvents,
} from '../event-store/cache/eventRepository';
import {
  bumpRecentThread,
  rekeyRecentThread,
  updateRecentThreadSummary,
} from '../event-store/threads/recentThreads';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { getCrossRoomThreadIndexKey } from '../threads/cross-room/crossRoomThreadIndexKey';
import { getCompactRoomSectionsAtom } from '../threads/overview/compactRoomSections';
import * as bannerCss from '../threads/ThreadContextBanner.css';
import {
  useRoomViewThreadState,
  type LiveRoomPeekFocus,
  type RoomViewThreadState,
} from './useRoomViewThreadState';

const USER_ID = '@alice:example.org';
const ROOM_ID = '!room:example.org';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const joinedRooms = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getSafeUserId: () => USER_ID,
    getHomeserverUrl: () => 'https://example.org',
    getRooms: () => joinedRooms.list,
    getRoom: (id: string) => joinedRooms.list.find((room) => (room as Room).roomId === id),
  }),
}));
const navigation = vi.hoisted(() => ({
  navigatePath: vi.fn(),
  navigateRoom: vi.fn(),
  navigateRoomFocusEvent: vi.fn(),
  navigateRoomThread: vi.fn(),
}));
vi.mock('../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
vi.mock('../navigation/useEdgeSwipeBack', () => ({ useEdgeSwipeBack: vi.fn() }));
vi.mock('../navigation/useEdgeSwipeForward', () => ({ useEdgeSwipeForward: vi.fn() }));
vi.mock('../event-store/threads/recentThreads', () => ({
  bumpRecentThread: vi.fn(),
  rekeyRecentThread: vi.fn(),
  updateRecentThreadSummary: vi.fn(),
}));
vi.mock('../event-store/threads/recentThreadSummaryUtils', () => ({
  resolveRecentThreadSummaryText: ({ summaryInfo }: { summaryInfo?: ThreadSummaryInfo }) =>
    summaryInfo?.summaryText ?? 'Root',
}));
const summaries = vi.hoisted(() => new Map<string, ThreadSummaryInfo>());
vi.mock('../event-store/threads/useRoomThreadSummaryState', () => ({
  useRoomThreadSummaryState: () => ({ summaryMap: summaries, storeThreadSummary: vi.fn() }),
}));
const resolvedThreadRoot = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock('../threads/useThreadRootEvent', () => ({
  useThreadRootEvent: () => resolvedThreadRoot.current,
}));
// What this room's event cache holds of a thread: its root and its rows.
const cachedPage = vi.hoisted(() => ({ rootEvent: undefined, events: [] as unknown[] }));
vi.mock('../event-store/cache/eventRepository', () => ({
  isAllThreadsEventRemoved: vi.fn(() => false),
  loadLatestCachedThreadEvents: vi.fn(async () => ({ ...cachedPage })),
}));
const viewMode = vi.hoisted(() => ({ current: 'compact' }));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: viewMode.current, setViewMode: vi.fn() }),
}));

/** A joined room that holds the events of `eventIds`. */
const roomHolding = (roomId: string, eventIds: string[] = []) =>
  ({
    roomId,
    getMyMembership: () => 'join',
    getCanonicalAlias: () => null,
    getThread: () => undefined,
    findEventById: (eventId: string) =>
      eventIds.includes(eventId)
        ? new MatrixEvent({
            event_id: eventId,
            room_id: roomId,
            type: 'm.room.message',
            sender: USER_ID,
            origin_server_ts: 1,
            content: { msgtype: 'm.text', body: 'Root' },
          })
        : undefined,
  }) as unknown as Room;

let room = roomHolding(ROOM_ID);

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  localStorage.clear();
  room = roomHolding(ROOM_ID);
  joinedRooms.list = [];
  cachedPage.rootEvent = undefined;
  cachedPage.events = [];
  skipActiveLiveSlide();
  document.body.replaceChildren();
  resolvedThreadRoot.current = undefined;
  summaries.clear();
  vi.mocked(isAllThreadsEventRemoved).mockReset();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  viewMode.current = 'compact';
});

const storeFilter = (filter: ThreadFilterState) =>
  localStorage.setItem(
    getRoomThreadFilterStorageKey(USER_ID, ROOM_ID),
    JSON.stringify(serializeThreadFilterState(filter))
  );

/** Mounts the hook in its own store and hands back a reader for its latest result. */
const mountThreadState = ({
  ...options
}: {
  columnsAvailable?: boolean;
  eventId?: string;
  forkAt?: string;
  hasMindroomAgents?: boolean;
  threadBodySwipeWithin?: RefObject<Element | null>;
  threadId?: string;
  enterLiveRoomPeek?: (peekFocus?: LiveRoomPeekFocus) => LiveThreadBackUnder | null;
  enterLiveForwardPeek?: (threadId: string) => LiveThreadBackUnder | null;
  spaceUnderLayer?: SpaceUnderLayerContextValue | null;
  allThreadsUnderLayer?: ReturnType<typeof useAllThreadsUnderLayer>;
  locationState?: unknown;
  screenSize?: ScreenSize;
} = {}) => {
  const store = createStore();
  let latest: RoomViewThreadState | undefined;
  const {
    spaceUnderLayer = null,
    allThreadsUnderLayer = null,
    locationState,
    screenSize: initialScreenSize = ScreenSize.Desktop,
    ...initialHookOptions
  } = options;
  let currentHookOptions = initialHookOptions;
  function Probe() {
    latest = useRoomViewThreadState({ room, ...currentHookOptions });
    return null;
  }
  // A new element each time, so an update renders the probe again.
  const tree = (screenSize: ScreenSize) => (
    <Provider store={store}>
      <AllThreadsUnderLayerContext value={allThreadsUnderLayer}>
        <SpaceUnderLayerContext value={spaceUnderLayer}>
          <UNSAFE_LocationContext
            value={{
              location: {
                pathname: `/home/${encodeURIComponent(ROOM_ID)}/`,
                search: '',
                hash: '',
                key: 'memory-entry',
                state: locationState,
              },
              navigationType: NavigationType.Push,
            }}
          >
            <ScreenSizeProvider value={screenSize}>
              <Probe />
            </ScreenSizeProvider>
          </UNSAFE_LocationContext>
        </SpaceUnderLayerContext>
      </AllThreadsUnderLayerContext>
    </Provider>
  );
  act(() => {
    renderer = create(tree(initialScreenSize));
  });
  const rerender = (overrides?: Partial<typeof initialHookOptions>, size = initialScreenSize) => {
    if (overrides) currentHookOptions = { ...currentHookOptions, ...overrides };
    act(() => renderer?.update(tree(size)));
  };
  return { store, current: () => latest as RoomViewThreadState, rerender };
};

describe('useRoomViewThreadState', () => {
  const enabled = (hook: typeof useEdgeSwipeBack | typeof useEdgeSwipeForward) =>
    vi.mocked(hook).mock.lastCall?.[1];

  it.each([
    ['ios', '', 0, true],
    ['android', '', 0, true],
    ['web', 'iPhone', 5, true],
    ['web', 'Android', 5, true],
    ['web', 'Windows', 5, false],
  ] as const)(
    'gates thread body swipe on %s with %s UA and %i touch points',
    (platform, userAgent, maxTouchPoints, allowBodyStart) => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(platform !== 'web');
      vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
      vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
      const threadBodySwipeWithin = { current: document.createElement('div') };
      const { rerender } = mountThreadState({ threadId: '$thread', threadBodySwipeWithin });
      const options = () => vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2];

      expect(options()).toMatchObject({ allowBodyStart, bodyWithin: threadBodySwipeWithin });
      rerender({ threadBodySwipeWithin: undefined });
      expect(options()?.allowBodyStart).toBe(false);
    }
  );

  it("keeps the swipe out of a thread off while a side panel takes the conversation's place", () => {
    const { store } = mountThreadState({ threadId: '$thread' });
    expect(enabled(useEdgeSwipeBack)).toBe(true);
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(enabled(useEdgeSwipeBack)).toBe(false);
  });

  it("keeps the swipe back into a thread off while a side panel takes the conversation's place", () => {
    const { store } = mountThreadState();
    act(() => store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    expect(enabled(useEdgeSwipeForward)).toBe(true);
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(enabled(useEdgeSwipeForward)).toBe(false);
  });

  it('keeps the record of the thread just left while the address still names it', () => {
    const { store, current } = mountThreadState({ threadId: '$a' });

    act(() => current().handleExitThread());

    expect(store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$a' });
  });

  it.each([
    ['a legacy overview marker', undefined],
    ['a saved overview index', 0],
  ] as const)(
    'steps Back to /threads with %s and no recorded history',
    (_, overviewHistoryIndex) => {
      const savedHistoryState: unknown = window.history.state;
      window.history.replaceState(
        {
          idx: 1,
          key: 'memory-entry',
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: '/threads',
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
            returnToOrigin: true,
            ...(overviewHistoryIndex === undefined ? {} : { overviewHistoryIndex }),
          }),
        },
        ''
      );
      const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
      try {
        const { current } = mountThreadState({ threadId: '$thread' });
        act(() => current().handleExitThread());
        expect(back).toHaveBeenCalledOnce();
        expect(navigation.navigatePath).not.toHaveBeenCalled();
        expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
      } finally {
        window.history.replaceState(savedHistoryState, '');
      }
    }
  );

  it('remembers a thread opened in its room as recent', () => {
    mountThreadState({ threadId: '$root' });

    expect(bumpRecentThread).toHaveBeenCalledWith(ROOM_ID, '$root', undefined, 'Root');
  });

  it('records an open parent thread, not a return to its fork draft from elsewhere', () => {
    const { rerender } = mountThreadState({ threadId: '$root', forkAt: '$point' });
    expect(bumpRecentThread).not.toHaveBeenCalled();

    rerender({ forkAt: undefined });
    expect(bumpRecentThread).toHaveBeenCalledExactlyOnceWith(ROOM_ID, '$root', undefined, 'Root');
  });

  it('updates a new summary without bumping the thread until it is revisited', () => {
    const { rerender } = mountThreadState({ threadId: '$root' });
    summaries.set('$root', { summaryText: 'New summary' });
    rerender();
    expect(bumpRecentThread).toHaveBeenCalledOnce();
    expect(updateRecentThreadSummary).toHaveBeenCalledExactlyOnceWith(
      ROOM_ID,
      '$root',
      'New summary'
    );

    rerender({ threadId: undefined });
    rerender({ threadId: '$root' });
    expect(bumpRecentThread).toHaveBeenCalledTimes(2);
  });

  it('rekeys a destination permalink without bumping it or losing its temporary view', () => {
    const { rerender } = mountThreadState({
      threadId: '$reply',
      locationState: historyStack.destinationVisitState('room', 'return', 'permalink-visit'),
    });
    resolvedThreadRoot.current = '$root';
    rerender();
    expect(bumpRecentThread).toHaveBeenCalledExactlyOnceWith(ROOM_ID, '$reply', undefined, 'Root');
    expect(rekeyRecentThread).toHaveBeenCalledExactlyOnceWith(ROOM_ID, '$reply', '$root');
    expect(navigation.navigateRoomThread).toHaveBeenCalledWith(ROOM_ID, '$root', undefined, {
      replace: true,
      state: { destinationVisit: { kind: 'room', entry: 'return' }, phoneNavDrawerClosed: true },
    });
  });

  it('remembers no thread another joined room holds', () => {
    joinedRooms.list = [room, roomHolding('!other:example.org', ['$elsewhere'])];

    mountThreadState({ threadId: '$elsewhere' });

    expect(bumpRecentThread).not.toHaveBeenCalled();
  });

  it('opens a thread this room does not hold in the joined room that holds its root', () => {
    const other = roomHolding('!other:example.org', ['$elsewhere']);
    joinedRooms.list = [room, other];
    const { current } = mountThreadState({ threadId: '$elsewhere', eventId: '$reply' });

    act(() => current().handleThreadLoadError('$elsewhere'));

    expect(navigation.navigateRoomThread).toHaveBeenCalledWith(
      '!other:example.org',
      '$elsewhere',
      '$reply',
      { replace: true, preserveOverviewOrigin: true }
    );
    expect(current().threadNotFound).toBe(false);
  });

  it('keeps the temporary view on a destination redirected to the room that holds its thread', () => {
    const other = roomHolding('!other:example.org', ['$elsewhere']);
    joinedRooms.list = [room, other];
    const { current } = mountThreadState({
      threadId: '$elsewhere',
      locationState: historyStack.destinationVisitState('room', 'cold'),
    });

    act(() => current().handleThreadLoadError('$elsewhere'));

    expect(navigation.navigateRoomThread).toHaveBeenCalledWith(
      '!other:example.org',
      '$elsewhere',
      undefined,
      {
        replace: true,
        preserveOverviewOrigin: true,
        state: { destinationVisit: { kind: 'room', entry: 'cold' }, openedFromOutside: true },
      }
    );
  });

  it('shows a thread that no joined room holds and the cache holds nothing of as not found', async () => {
    const left = {
      ...roomHolding('!left:example.org', ['$elsewhere']),
      getMyMembership: () => 'leave',
    };
    joinedRooms.list = [room, left];
    const { current } = mountThreadState({ threadId: '$elsewhere' });

    await act(async () => current().handleThreadLoadError('$elsewhere'));

    expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
    expect(current().threadNotFound).toBe(true);
  });

  it.each([undefined, '$unreadable'])(
    'lets a readable reply open in the same thread after a failed open with target %s',
    async (eventId) => {
      const { current, rerender } = mountThreadState({ threadId: '$root', eventId });

      await act(async () => current().handleThreadLoadError('$root'));
      expect(current().threadNotFound).toBe(true);

      rerender({ eventId: '$readable' });
      expect(current().effectiveThreadId).toBe('$root');
      expect(current().threadNotFound).toBe(false);
    }
  );

  it.each(['resolves empty', 'rejects'])(
    'ignores the cache read for a failed target that %s after navigating to a different reply',
    async (outcome) => {
      let finishRead!: () => void;
      vi.mocked(loadLatestCachedThreadEvents).mockReturnValueOnce(
        new Promise((resolve, reject) => {
          finishRead = () => {
            if (outcome === 'rejects') reject(new Error('Cache unavailable'));
            else resolve({ events: [], hasMoreBefore: false });
          };
        })
      );
      const { current, rerender } = mountThreadState({ threadId: '$root', eventId: '$unreadable' });
      act(() => current().handleThreadLoadError('$root'));
      expect(loadLatestCachedThreadEvents).toHaveBeenCalledOnce();

      rerender({ eventId: '$readable' });
      await act(async () => finishRead());
      expect(current().threadNotFound).toBe(false);
    }
  );

  it.each([
    ['its root', { rootEvent: { event_id: '$cached' }, events: [] }],
    ['replies of it', { rootEvent: undefined, events: [{ event_id: '$reply' }] }],
  ])(
    'keeps a thread that does not load while the cache holds %s for this room',
    async (_, page) => {
      Object.assign(cachedPage, page);
      joinedRooms.list = [room];
      const { current } = mountThreadState({ threadId: '$cached' });

      await act(async () => current().handleThreadLoadError('$cached'));

      expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
      expect(current().threadNotFound).toBe(false);
    }
  );

  it('tries a thread that was not found again when it is opened again', async () => {
    const store = createStore();
    let latest: RoomViewThreadState | undefined;
    function Probe({ threadId }: { threadId?: string }) {
      latest = useRoomViewThreadState({ room, threadId });
      return null;
    }
    const show = (threadId?: string) =>
      act(() => {
        const tree = (
          <Provider store={store}>
            <Probe threadId={threadId} />
          </Provider>
        );
        if (renderer) renderer.update(tree);
        else renderer = create(tree);
      });
    show('$elsewhere');
    await act(async () => latest?.handleThreadLoadError('$elsewhere'));
    expect(latest?.threadNotFound).toBe(true);

    show(undefined);
    show('$elsewhere');
    expect(latest?.threadNotFound).toBe(false);
  });

  it('applies the thread filter stored for the room', () => {
    storeFilter({ ...createDefaultThreadFilterState(), resolved: 'exclude' });

    const { current } = mountThreadState();

    expect(current().threadFilterState.resolved).toBe('exclude');
  });

  it('commits pending Threads search without persisting the local sort', () => {
    viewMode.current = 'threaded';
    const { store, current } = mountThreadState();

    vi.useFakeTimers();
    act(() => current().handleSearchQueryChange('-is:resolved'));
    act(() => current().handleSortDirectionChange());
    act(() => current().handleSortDirectionChange());
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    vi.useRealTimers();

    expect(current().threadFilterState).toMatchObject({
      resolved: 'exclude',
      sortDirection: 'asc',
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      resolved: 'exclude',
      sortBy: 'lastReply',
      sortDirection: 'desc',
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, '!other:example.org'))).toBeNull();
  });

  it.each(['desc', 'asc'] as const)(
    'starts each Threads visit in Natural with Compact Last Reply %s',
    (sortDirection) => {
      storeFilter({ ...createDefaultThreadFilterState(), sortDirection });
      const { current, rerender } = mountThreadState();
      const natural = { sortBy: 'natural', sortDirection: 'desc' };
      act(() => current().handleToggleThreadSortFreeze());
      expect(current().threadSortFreezeState).not.toBeNull();

      viewMode.current = 'threaded';
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);
      expect(current().threadSortFreezeState).toBeNull();
      act(() => current().handleSortDirectionChange());
      act(() => current().handleToggleThreadSortFreeze());

      viewMode.current = 'compact';
      rerender();
      expect(current().threadFilterState).toMatchObject({ sortBy: 'lastReply', sortDirection });
      expect(current().threadSortFreezeState).toBeNull();
      viewMode.current = 'threaded';
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);

      act(() => current().handleSortDirectionChange());
      room = roomHolding('!other:example.org');
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);
    }
  );

  it('cycles Threads sort locally, keeps it through Back, and leaves untouched Compact defaults alone', () => {
    viewMode.current = 'threaded';
    const { current, rerender, store } = mountThreadState();
    const atom = roomThreadFilterAtomFamily(USER_ID, ROOM_ID);
    const storageKey = getRoomThreadFilterStorageKey(USER_ID, ROOM_ID);
    const sort = () => current().threadFilterState;
    const clickSort = () => act(() => current().handleSortDirectionChange());
    clickSort();
    rerender({ threadId: '$thread' });
    rerender({ threadId: undefined });
    expect(sort()).toMatchObject({ sortBy: 'lastReply', sortDirection: 'desc' });
    act(() => current().handleToggleThreadSortFreeze());
    clickSort();
    expect(sort()).toMatchObject({ sortBy: 'lastReply', sortDirection: 'asc' });
    clickSort();
    expect(sort()).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(current().threadSortFreezeState).toBeNull();
    expect(store.get(atom)).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();

    clickSort();
    act(() => current().handleReset());
    expect(sort()).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(store.get(atom)).toBeNull();
    viewMode.current = 'compact';
    rerender();
    expect(sort()).toMatchObject({ resolved: 'exclude', snoozed: 'exclude' });
  });

  it('applies and resets saved Threads filters without changing stored Compact sort', () => {
    viewMode.current = 'threaded';
    storeFilter({ ...createDefaultThreadFilterState(), sortDirection: 'asc' });
    const { current, store } = mountThreadState();
    const atom = roomThreadFilterAtomFamily(USER_ID, ROOM_ID);
    const compactSort = { sortBy: 'lastReply', sortDirection: 'asc' };
    const saved = { ...createDefaultThreadFilterState(), resolved: 'include' as const };
    act(() => current().savedViewsControls.onApplyView(saved));
    expect(current().threadFilterState).toEqual(saved);
    expect(store.get(atom)).toMatchObject({ ...compactSort, resolved: 'include' });

    act(() => current().handleToggleForMe());
    expect(current().threadFilterState).toEqual({ ...saved, forMe: true });
    expect(store.get(atom)).toMatchObject({ ...compactSort, forMe: true });

    act(() => current().handleReset());
    expect(current().threadFilterState).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(store.get(atom)).toMatchObject({ ...compactSort, resolved: 'any', forMe: false });
  });

  it('hides resolved threads in Compact until the reader chooses otherwise', () => {
    const { current } = mountThreadState();
    expect(current().threadFilterState.resolved).toBe('exclude');

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, resolved: 'any' })));
    expect(current().threadFilterState.resolved).toBe('any');

    act(() => renderer?.unmount());
    expect(mountThreadState().current().threadFilterState.resolved).toBe('any');
  });

  it('hides snoozed threads in Compact, and keeps that through another filter change', () => {
    const { current } = mountThreadState();
    expect(current().threadFilterState.snoozed).toBe('exclude');

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, resolved: 'any' })));
    expect(current().threadFilterState.snoozed).toBe('exclude');

    act(() => renderer?.unmount());
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.snoozed).toBe('exclude');
  });

  it('shows snoozed threads by default outside Compact', () => {
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.snoozed).toBe('any');
  });

  it('keeps a sending root visible when it starts streaming in default Threads', () => {
    viewMode.current = 'threaded';
    const { current } = mountThreadState();
    const root: ThreadRecord = {
      roomId: ROOM_ID,
      threadRootId: '$sending',
      presentation: {
        summaryInfo: undefined,
        summaryText: undefined,
        rootPreviewText: undefined,
        latestReplyPreviewText: undefined,
        lastSenderId: undefined,
        lastSenderDisplayName: undefined,
        messageCount: 0,
        participantIds: [],
        replyParticipantIds: [],
        primarySummaryText: undefined,
        recentThreadSummaryText: undefined,
      },
      absoluteIndex: 0,
      status: {
        isKnownThreadRoot: true,
        replyCount: 0,
        isResolved: false,
        isUnread: false,
        isStreaming: false,
        hasPendingSend: true,
        scheduledTaskCount: 0,
        tags: [],
      },
    };
    expect(matchesThreadRecordFilterState(root, current().threadFilterState)).toBe(true);
    root.status.hasPendingSend = false;
    root.status.isStreaming = true;
    expect(matchesThreadRecordFilterState(root, current().threadFilterState)).toBe(true);
  });

  it('shows resolved threads by default outside Compact', () => {
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.resolved).toBe('any');
  });

  it('applies For me in rooms without agents until reset', () => {
    const { current } = mountThreadState({ hasMindroomAgents: false });
    act(() => current().handleToggleForMe());
    expect(current().threadFilterState.forMe).toBe(true);
    act(() => current().handleReset());
    expect(current().threadFilterState.forMe).toBe(false);
  });

  it.each(['compact', 'threaded'] as const)(
    'flushes pending search when toggling Agents only in %s and keeps For me',
    (mode) => {
      viewMode.current = mode;
      const { current } = mountThreadState();
      act(() => current().handleToggleForMe());
      act(() => current().handleSearchQueryChange('garden'));
      expect(current().threadFilterState.freeText).toBe('');
      act(() => current().handleUpdateFilters(toggleAgentsOnlyFilter));
      expect(current().threadFilterState).toMatchObject({
        freeText: 'garden',
        forMe: true,
        agent: 'include',
      });
      act(() => current().handleUpdateFilters(toggleAgentsOnlyFilter));
      expect(current().threadFilterState.agent).toBeUndefined();
    }
  );

  it('keeps agent filters stored but inactive in a room without agents', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      agent: 'include',
      streaming: 'include',
      sortBy: 'natural',
    });

    const { store, current } = mountThreadState({ hasMindroomAgents: false });

    expect(current().threadFilterState.streaming).toBe('any');
    expect(current().threadFilterState.agent).toBeUndefined();
    expect(current().threadFilterState.sortBy).toBe('natural');
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      agent: 'include',
      streaming: 'include',
    });
  });

  it('locks and unlocks the sort order, and forgets the lock when the sort turns natural', () => {
    const { current } = mountThreadState();

    act(() => current().handleToggleThreadSortFreeze());
    expect(current().threadSortFreezeState).toEqual({ controlSignature: null, orderedRootIds: [] });

    act(() => current().handleSortDirectionChange());
    expect(current().threadFilterState).toMatchObject({
      sortBy: 'lastReply',
      sortDirection: 'asc',
    });
    expect(current().threadSortFreezeState).not.toBeNull();

    act(() => current().handleSortDirectionChange());
    expect(current().threadFilterState.sortBy).toBe('natural');
    expect(current().threadSortFreezeState).toBeNull();
  });

  it('clears every tag filter or every chosen person in one change, keeping the rest', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      tags: new Map([
        ['bug', 'include'],
        ['docs', 'exclude'],
      ]),
      people: ['@bob:example.org', '@carol:example.org'],
    });
    const { store, current } = mountThreadState();

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, tags: new Map() })));
    expect(current().threadFilterState.tags.size).toBe(0);
    expect(current().threadFilterState.people).toEqual(['@bob:example.org', '@carol:example.org']);

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, people: undefined })));
    expect(current().threadFilterState.people).toBeUndefined();
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      resolved: 'exclude',
      people: undefined,
    });
  });

  it('applies a typed query that is still waiting before it clears the tags', () => {
    const { current } = mountThreadState();

    act(() => current().handleSearchQueryChange('tag:bug launch'));
    act(() => current().handleUpdateFilters((prev) => ({ ...prev, tags: new Map() })));

    expect(current().threadFilterState.tags.size).toBe(0);
    expect(current().threadFilterState.freeText).toBe('launch');
  });

  it('shows ignored threads without changing the other room filters', () => {
    const { current } = mountThreadState();
    const before = current().threadFilterState;

    act(() => current().handleShowIgnored());

    expect(current().threadFilterState).toEqual({ ...before, ignored: 'any' });
  });

  it('turns Compact Sections on for the account and leaves every filter as it was', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      snoozed: 'exclude',
      unread: 'include',
      freeText: 'launch',
    });
    const { store, current } = mountThreadState();
    const before = current().threadFilterState;
    expect(current().threadSections).toBe(false);

    act(() => current().handleSelectLayout('group'));

    expect(current().threadSections).toBe(true);
    expect(store.get(getCompactRoomSectionsAtom(USER_ID)).on).toBe(true);
    // Sections group whatever the filters show: no filter changes with them.
    expect(current().threadFilterState).toEqual(before);

    act(() => current().handleSelectLayout('list'));
    expect(current().threadSections).toBe(false);
    expect(current().threadFilterState).toEqual(before);
  });

  it('keeps the sort lock off while Compact shows sections, which have their own order', () => {
    const { current } = mountThreadState();
    act(() => current().handleSelectLayout('group'));

    act(() => current().handleToggleThreadSortFreeze());

    expect(current().threadSortFreezeState).toBeNull();
  });

  it('shows no sections in a room without agents, whose cards keep their sort', () => {
    const { store, current } = mountThreadState({
      hasMindroomAgents: false,
    });

    act(() => current().handleSelectLayout('group'));

    expect(store.get(getCompactRoomSectionsAtom(USER_ID)).on).toBe(true);
    expect(current().threadSections).toBe(false);
  });

  it('shows no sections in the Threads view', () => {
    viewMode.current = 'threaded';
    const { current } = mountThreadState();

    act(() => current().handleSelectLayout('group'));

    expect(current().threadSections).toBe(false);
  });

  it('toggles Columns on wide panes, switches to vertical Group when clicking Group from Columns, and preserves stored preference when narrow', () => {
    const wide = mountThreadState({ columnsAvailable: true });
    expect(wide.current().threadColumns).toBe(false);

    act(() => wide.current().handleSelectLayout('columns'));
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(true);
    expect(wide.store.get(getCompactRoomSectionsAtom(USER_ID))).toMatchObject({
      on: true,
      columns: true,
    });

    // Clicking Group while Columns is active switches to vertical sections (keeps on: true).
    act(() => wide.current().handleSelectLayout('group'));
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(false);

    // Re-enable Columns, then narrow pane: falls back to vertical sections without losing stored columns: true.
    act(() => wide.current().handleSelectLayout('columns'));
    expect(wide.current().threadColumns).toBe(true);

    wide.rerender({ columnsAvailable: false });
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(false);
    expect(wide.store.get(getCompactRoomSectionsAtom(USER_ID)).columns).toBe(true);

    // Widening again restores Columns mode automatically.
    wide.rerender({ columnsAvailable: true });
    expect(wide.current().threadColumns).toBe(true);
  });
});

it('persists Time and visibility, clears to Compact defaults, and lifts only snooze exclusion', () => {
  const { current, store } = mountThreadState();
  const time = { kind: 'within', days: 7 } as const;
  act(() => current().handleUpdateFilters((prev) => ({ ...prev, time, unread: 'include' })));
  act(() => current().handleShowSnoozed());
  expect(current().threadFilterState).toMatchObject({
    time,
    unread: 'include',
    resolved: 'exclude',
    snoozed: 'any',
  });
  expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))?.time).toEqual(time);
  act(() => current().handleReset());
  expect(current().threadFilterState).toMatchObject({
    resolved: 'exclude',
    snoozed: 'exclude',
    unread: 'any',
  });
  expect(current().threadFilterState.time).toBeUndefined();
});

describe('useRoomViewThreadState interactive swipe & live slide wiring', () => {
  const mountPhoneStage = (label: string) => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const page = document.createElement('div');
    page.setAttribute(PHONE_PAGE, '');
    page.textContent = label;
    stage.append(page);
    document.body.append(stage);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      top: 0,
      left: 0,
      right: 390,
      bottom: 844,
      toJSON: () => ({}),
    });
    return { stage, page };
  };

  const makeLiveLayers = (parent: HTMLElement) => {
    const liveStage = document.createElement('div');
    const under = document.createElement('div');
    const over = document.createElement('div');
    liveStage.append(under, over);
    parent.append(liveStage);
    vi.spyOn(liveStage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      top: 0,
      left: 0,
      right: 390,
      bottom: 844,
      toJSON: () => ({}),
    });
    return { liveStage, under, over };
  };

  it('registers PAGE priority and interactive begin scenes on back and forward edge swipes', () => {
    const { store } = mountThreadState({ threadId: '$thread' });
    const backOptions = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2];
    expect(backOptions?.priority).toBe(SWIPE_PRIORITY.PAGE);
    expect(typeof backOptions?.begin).toBe('function');

    act(() => store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    const forwardOptions = vi.mocked(useEdgeSwipeForward).mock.lastCall?.[2];
    expect(forwardOptions?.priority).toBe(SWIPE_PRIORITY.PAGE);
    expect(typeof forwardOptions?.begin).toBe('function');
  });

  it('returns from a cross-room destination to the exact source entry by Back and by swipe', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
    const { stage } = mountPhoneStage('Destination thread');
    const enterLiveRoomPeek = vi.fn();
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const sessionId = createSessionId('https://example.org', USER_ID);
    vi.spyOn(historyStack, 'historyAt').mockReturnValue({
      index: 1,
      entries: [
        {
          key: 'source',
          pathname: '/home/!source%3Aexample.org/',
          search: '?threadId=%24draftThread',
          hash: '#source',
          sessionId,
        },
        {
          key: 'memory-entry',
          pathname: `/home/${encodeURIComponent(ROOM_ID)}/`,
          search: '?threadId=%24thread',
          hash: '',
          sessionId,
        },
      ],
    });
    const { current } = mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek,
      locationState: historyStack.destinationVisitState('room', 'return'),
    });

    expect(current().getKeepDestination()).toEqual({
      roomId: '!source:example.org',
      threadId: '$draftThread',
    });
    act(() => current().handleExitThread());
    expect(back).toHaveBeenCalledTimes(1);

    const scene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
      axisSign: 1,
      dirSign: 1,
    });
    expect(stage.querySelector('[data-swipe-backdrop]')).not.toBeNull();
    await scene!.settle(true, 0, 260);
    act(() => {
      scene!.commit();
      scene!.cleanup(true);
    });
    expect(back).toHaveBeenCalledTimes(2);
    expect(enterLiveRoomPeek).not.toHaveBeenCalled();
    expect(navigation.navigatePath).not.toHaveBeenCalled();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
  });

  it('falls back to the destination room when a restored link has no recorded source', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    vi.spyOn(historyStack, 'historyAt').mockReturnValue(historyStack.emptyHistoryStack);
    const { current } = mountThreadState({
      threadId: '$thread',
      locationState: historyStack.destinationVisitState('room', 'return'),
    });

    act(() => current().handleExitThread());
    expect(back).not.toHaveBeenCalled();
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledWith(ROOM_ID, '$thread', {
      replace: true,
    });
  });

  it('cancelled back and forward drags leave route navigation and lastExitedThreadAtom untouched', async () => {
    const { page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const backExit = vi.fn();
    const { store } = mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek: () => ({ stage: liveStage, over, under, exit: backExit }),
    });
    const backBegin = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin;
    const backScene = backBegin?.({ axisSign: 1, dirSign: 1 });
    expect(backScene).not.toBeNull();

    backScene!.update(90, 90 / 390);
    expect(over.style.translate).toBe('90px');
    await backScene!.settle(false, 0, 90);
    backScene!.cleanup(false);

    expect(backExit).toHaveBeenCalledWith(false);
    expect(store.get(lastExitedThreadAtom)).toBeNull();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Cancelled end-edge forward drag preserves lastExitedThreadAtom and cleans up live over layer.
    const fwdExit = vi.fn();
    const enterLiveForwardPeek = vi.fn((_id: string): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit: fwdExit,
    }));
    const fwd = mountThreadState({ enterLiveForwardPeek });
    act(() => fwd.store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    fwd.rerender();

    const fwdBegin = vi.mocked(useEdgeSwipeForward).mock.lastCall?.[2]?.begin;
    const fwdScene = fwdBegin?.({ axisSign: -1, dirSign: 1 });
    expect(fwdScene).not.toBeNull();
    expect(enterLiveForwardPeek).toHaveBeenCalledWith('$thread');

    fwdScene!.update(80, 80 / 390);
    await fwdScene!.settle(false, 0, 80);
    fwdScene!.cleanup(false);

    expect(fwdExit).toHaveBeenCalledWith(false);
    expect(fwd.store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$thread' });
    expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
  });

  it('committed live back drag exits thread, sets lastExitedThreadAtom, and completes handoff cleanly', async () => {
    const { page } = mountPhoneStage('Active Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const { store } = mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek: () => ({ stage: liveStage, over, under, exit }),
    });
    const begin = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin;
    const scene = begin?.({ axisSign: 1, dirSign: 1 });
    expect(scene).not.toBeNull();

    scene!.update(260, 260 / 390);
    await scene!.settle(true, 0, 260);
    act(() => {
      scene!.commit();
      scene!.cleanup(true);
    });

    expect(store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$thread' });
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledWith(ROOM_ID, '$thread', {
      replace: true,
    });
    completeLiveSlideHandoff();
    expect(exit).toHaveBeenCalledWith(true);
  });

  it.each([
    'valid before widening',
    'collapsed',
    'summary',
    'current thread first',
    'left',
    'deleted',
    'other account',
    'left Space',
    'not a Space',
    'not filling',
    'left mid-swipe',
    'deleted in cache mid-swipe',
  ])('handles a previous thread that is %s', async (status) => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
    const { stage, page } = mountPhoneStage('Thread B');
    const previousRoom = Object.assign(roomHolding(ROOM_ID, ['$a']), { name: 'Room A' });
    const hasChrome = ['valid before widening', 'collapsed', 'summary'].includes(status);
    const collapsed = status === 'collapsed';
    const summary = status === 'summary';
    if (summary) {
      const event = new MatrixEvent({
        event_id: '$title',
        room_id: ROOM_ID,
        type: 'm.room.message',
        content: { msgtype: 'm.notice', body: 'Summary A', 'io.mindroom.thread_summary': {} },
      });
      vi.spyOn(previousRoom, 'getThread').mockReturnValue({ events: [event] } as unknown as Thread);
    }
    if (hasChrome) {
      page.innerHTML = `
        <div data-room-header><header><h1 id="room-title" dir="auto" data-own-direction="">Room B</h1></header></div>
        <div data-thread-context-banner class="${collapsed ? bannerCss.Collapsed : ''}">
          <div class="${collapsed ? '' : bannerCss.TitleRow}${summary ? ` ${bannerCss.NarrowPhoneTitleRow}` : ''}">
            <button data-testid="live-back" aria-label="thread.back">Back</button>
            <div class="${bannerCss.RowActions}"><button>Linked threads: 4</button></div>
            ${
              collapsed
                ? ''
                : `<span class="${summary ? bannerCss.PhoneRootTitle : bannerCss.PhoneTitle}"
              ${summary ? 'data-thread-context-root-title' : 'data-thread-context-summary'} title="Thread B">Thread B</span>`
            }
          </div>
        </div>
        <div data-room-footer><div><div data-editor-layout>Unsent draft</div></div></div>`;
    }
    const membership = vi.spyOn(previousRoom, 'getMyMembership');
    if (status === 'left') membership.mockReturnValue('leave');
    if (status === 'deleted') {
      const event = previousRoom.findEventById('$a')!;
      vi.spyOn(event, 'isRedacted').mockReturnValue(true);
      vi.spyOn(previousRoom, 'findEventById').mockReturnValue(event);
    }
    const spaceId = '!studio:example.org';
    const inSpace = status === 'left Space' || status === 'not a Space';
    joinedRooms.list = [
      previousRoom,
      Object.assign(roomHolding(spaceId), {
        getMyMembership: () => (status === 'left Space' ? 'leave' : 'join'),
        isSpaceRoom: () => status !== 'not a Space',
      }),
    ];
    const exitPath = '/threads/';
    const target = {
      roomId: ROOM_ID,
      threadId: '$a',
      sessionId:
        status === 'other account' ? 'other' : createSessionId('https://example.org', USER_ID),
      useHistoryBack: false,
    };
    const path = withSearchParam(
      inSpace ? getSpaceRoomPath(spaceId, ROOM_ID) : '/home/!room%3Aexample.org',
      { threadId: '$a' }
    );
    const frame = { ...target, path, state: withRoomThreadExitTargetState(null, target) };
    const usable = hasChrome || status === 'current thread first';
    const { current, rerender, store } = mountThreadState({
      screenSize: ScreenSize.Mobile,
      threadId: '$b',
      threadBodySwipeWithin: status === 'not filling' ? undefined : { current: page },
      locationState: withPreviousThreads(
        withRoomThreadExitTargetState(null, {
          roomId: ROOM_ID,
          threadId: '$b',
          exitPath,
          returnToOrigin: true,
          useHistoryBack: false,
        }),
        status === 'current thread first' ? [{ ...frame, threadId: '$b' }, frame] : [frame]
      ),
    });
    const [fallback, , options] = vi.mocked(useEdgeSwipeBack).mock.lastCall!;
    const scene = options?.begin?.({ dirSign: 1, axisSign: 1 });
    const preview = document.querySelector('[data-thread-swipe-preview]');
    if (hasChrome) {
      const name = preview?.querySelector('[data-preview-part="room"] h1');
      const bar = preview?.querySelector('[data-preview-part="thread"]');
      expect(name?.textContent).toBe('Room A');
      expect(name?.getAttribute('data-own-direction')).toBe('');
      expect(bar?.textContent).toBe(collapsed ? 'Back' : summary ? 'BackSummary A' : 'BackRoot');
      if (collapsed) {
        expect(bar?.classList.contains(bannerCss.Collapsed)).toBe(true);
        expect(preview?.querySelector('[data-preview-part="composer"]')).toBeTruthy();
        expect(preview?.querySelector('[data-preview-part="avatar"]')).toBeTruthy();
      } else {
        const title = bar?.querySelector(
          `.${summary ? bannerCss.PhoneTitle : bannerCss.PhoneRootTitle}`
        );
        expect(title?.getAttribute('data-own-direction')).toBe('block');
        const row = bar?.querySelector(`.${bannerCss.PhoneTitleRow}`);
        const actions = row?.querySelector(`.${bannerCss.RowActions}`);
        expect(row?.classList.contains(bannerCss.NarrowPhoneTitleRow)).toBe(summary);
        expect(actions?.nextElementSibling?.classList.contains(bannerCss.TitleColumn)).toBe(true);
        expect(actions?.children).toHaveLength(2);
      }
      expect(preview?.innerHTML).not.toMatch(/Room B|Thread B|Linked threads|Unsent draft/);
      expect(
        preview?.querySelector(
          '[id], [data-testid], [data-room-header], [data-thread-context-banner], [data-editor-layout]'
        )
      ).toBeNull();
      expect(preview?.getAttribute('aria-hidden')).toBe('true');
    } else {
      expect(preview?.textContent).toBe(
        usable || status.endsWith('mid-swipe') ? 'Root' : undefined
      );
    }
    if (status === 'left mid-swipe') membership.mockReturnValue('leave');
    if (status === 'deleted in cache mid-swipe') {
      vi.mocked(isAllThreadsEventRemoved).mockImplementation(
        (sessionId, roomId, threadId) =>
          sessionId === target.sessionId && roomId === target.roomId && threadId === target.threadId
      );
    }
    act(() => scene!.commit());
    scene!.cleanup(true);
    completeLiveSlideHandoff();
    const expected = usable
      ? [
          path,
          {
            replace: true,
            state: withRoomThreadExitTargetState(null, {
              ...target,
              exitPath: undefined,
              useRecordedExit: true,
            }),
          },
        ]
      : [exitPath, { replace: true }];
    expect(navigation.navigatePath).toHaveBeenLastCalledWith(...expected);
    if (usable) expect(store.get(lastExitedThreadAtom)).toBeNull();
    act(fallback);
    expect(navigation.navigatePath).toHaveBeenLastCalledWith(...expected);
    await act(async () => current().handleExitThread());
    expect(navigation.navigatePath).toHaveBeenLastCalledWith(exitPath, { replace: true });
    if (status === 'valid before widening') {
      stage.remove();
      rerender(undefined, ScreenSize.Tablet);
      const [wideBack, enabled, wideOptions] = vi.mocked(useEdgeSwipeBack).mock.lastCall!;
      expect(enabled).toBe(true);
      expect(wideOptions?.allowBodyStart).toBe(true);
      expect(wideOptions?.begin?.({ dirSign: 1, axisSign: 1 })).toBeNull();
      navigation.navigatePath.mockClear();
      act(wideBack);
      expect(navigation.navigatePath).toHaveBeenCalledExactlyOnceWith(exitPath, { replace: true });
    }
  });

  it('exits a swipe-restored thread to its own room entry, not the older thread behind it', async () => {
    const path = '/home/!room%3Aexample.org/%24approval/?focusEvent=1';
    vi.spyOn(historyStack, 'currentHistoryLocation').mockReturnValue({
      pathname: '/home/!room%3Aexample.org/',
      search: '?threadId=%24a',
      hash: '',
    });
    vi.spyOn(historyStack, 'previousHistoryOrigin').mockReturnValue({
      path: '/home/!room%3Aexample.org/?threadId=%24b',
      steps: 1,
    });
    const { current } = mountThreadState({
      threadId: '$a',
      locationState: withRoomThreadExitTargetState(null, {
        roomId: ROOM_ID,
        threadId: '$a',
        exitPath: path,
        useHistoryBack: false,
        useRecordedExit: true,
      }),
    });
    await act(async () => current().handleExitThread());
    expect(navigation.navigatePath).toHaveBeenCalledWith(path, {
      replace: true,
      state: historyStack.RETURN_TO_ROOM_STATE,
    });
  });

  it('passes an approval review destination to the live Back peek', () => {
    const { page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const enterLiveRoomPeek = vi.fn(() => ({ stage: liveStage, under, over, exit: vi.fn() }));
    mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek,
      locationState: withRoomThreadExitTargetState(undefined, {
        roomId: ROOM_ID,
        threadId: '$thread',
        exitPath: `/home/${encodeURIComponent(ROOM_ID)}/%24approval/?focusEvent=1&focusRoomTimeline=1`,
      }),
    });
    const begin = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin;
    const scene = begin?.({ axisSign: 1, dirSign: 1 });
    expect(scene).not.toBeNull();
    scene!.cleanup(false);
    expect(enterLiveRoomPeek).toHaveBeenCalledWith({
      eventId: '$approval',
      focusRoomTimeline: true,
    });
  });

  it('passes exact peek focus targets for room exits, routes Space returns through SpaceUnderLayerContext, and falls back to neutral backdrop on cold reload', () => {
    const { stage, page } = mountPhoneStage('');
    const { liveStage, under, over } = makeLiveLayers(page);

    const enterLiveRoomPeek = vi.fn((_peekFocus?: LiveRoomPeekFocus): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit: vi.fn(),
    }));
    const enterLiveSpaceThreadsPeek = vi.fn((): LiveThreadBackUnder | null => ({
      stage: liveStage,
      over,
      under,
      exit: vi.fn(),
    }));
    const spaceUnderLayer: SpaceUnderLayerContextValue = {
      hasWarmSpaceThreads: () => true,
      enterLiveSpaceThreadsPeek,
      isSpaceSlideOwningThread: () => false,
    };

    const savedHistoryState: unknown = window.history.state;
    window.history.replaceState(null, '');
    try {
      // 1. Direct exit (!returnsToRoom): passes effectiveThreadId so Compact focuses the card.
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const directScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(directScene).not.toBeNull();
      expect(enterLiveRoomPeek).toHaveBeenCalledWith({ eventId: '$thread' });
      expect(enterLiveSpaceThreadsPeek).not.toHaveBeenCalled();
      directScene!.cleanup(false);

      // 2. Focused room return: passes origin focus event with onlyIfUnsaved.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          key: 'memory-entry',
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/%24older/?focusEvent=1`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const focusedScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(enterLiveRoomPeek).toHaveBeenCalledWith({ eventId: '$older', onlyIfUnsaved: true });
      focusedScene!.cleanup(false);

      // 3. Plain room return: passes undefined to keep saved scroll.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          key: 'memory-entry',
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const roomScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(enterLiveRoomPeek).toHaveBeenCalledWith(undefined);
      roomScene!.cleanup(false);

      // 4. Thread returning to Space All threads (warm): uses enterLiveSpaceThreadsPeek.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          key: 'memory-entry',
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: '/%21space%3Aexample.org/threads/',
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
            returnToOrigin: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const spaceScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(spaceScene).not.toBeNull();
      expect(enterLiveSpaceThreadsPeek).toHaveBeenCalledTimes(1);
      expect(enterLiveRoomPeek).not.toHaveBeenCalled();
      expect(stage.querySelector('[data-swipe-backdrop]')).toBeNull();
      spaceScene!.cleanup(false);

      // 5. Cold reload returning to Space All threads (enterLiveSpaceThreadsPeek returns null):
      // falls back cleanly to neutral themed backdrop without touching enterLiveRoomPeek.
      enterLiveSpaceThreadsPeek.mockReturnValueOnce(null);
      const coldScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(coldScene).not.toBeNull();
      expect(enterLiveRoomPeek).not.toHaveBeenCalled();
      expect(stage.querySelector('[data-swipe-backdrop]')).not.toBeNull();
      coldScene!.cleanup(false);
    } finally {
      window.history.replaceState(savedHistoryState, '');
    }
  });

  it('uses the live app-wide layer and claims Android Back to /threads/', async () => {
    const { stage, page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn();
    const enterLiveSpaceThreadsPeek = vi.fn();
    const enterLiveAllThreadsPeek = vi.fn((): LiveThreadBackUnder | null => ({
      stage: liveStage,
      under,
      over,
      exit,
    }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek,
      spaceUnderLayer: {
        hasWarmSpaceThreads: () => true,
        enterLiveSpaceThreadsPeek,
        isSpaceSlideOwningThread: () => false,
      },
      allThreadsUnderLayer: {
        enterLiveAllThreadsPeek,
        isAllThreadsSlideOwningThread: () => false,
      },
      locationState: withRoomThreadExitTargetState(undefined, {
        roomId: ROOM_ID,
        threadId: '$thread',
        exitPath: '/threads/',
        returnToOrigin: true,
      }),
    });
    const begin = () =>
      vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({ axisSign: 1, dirSign: 1 });
    const live = begin();
    expect(live).not.toBeNull();
    expect(stage.querySelector('[data-swipe-backdrop]')).toBeNull();
    live!.cleanup(false);

    enterLiveAllThreadsPeek.mockReturnValueOnce(null);
    const cold = begin();
    expect(stage.querySelector('[data-swipe-backdrop]')).not.toBeNull();
    cold!.cleanup(false);
    expect(enterLiveRoomPeek).not.toHaveBeenCalled();
    expect(enterLiveSpaceThreadsPeek).not.toHaveBeenCalled();

    act(() => {
      expect(runLiveHistoryBackSlide()).toBe(true);
    });
    expect(back).not.toHaveBeenCalled();
    await act(async () => {
      finishSwipeTransitions(liveStage);
    });
    expect(back).toHaveBeenCalledTimes(1);
    expect(enterLiveAllThreadsPeek).toHaveBeenCalledTimes(3);
    completeLiveSlideHandoff();
  });

  it.each(['/threads/', '/%21space%3Aexample.org/threads/'])(
    'claims Android Back to %s after a thread link replaces the open thread',
    async (exitPath) => {
      const threadPath = (threadId: string) =>
        `/home/${encodeURIComponent(ROOM_ID)}/?threadId=${encodeURIComponent(threadId)}`;
      const overview = { ...historyStack.historyPageOf(exitPath), key: 'overview', hash: '' };
      const threadExitTarget = {
        roomId: ROOM_ID,
        threadId: '$linked',
        exitPath,
        returnToOrigin: true,
      };
      const source = {
        ...historyStack.historyPageOf(threadPath('$source')),
        key: 'source',
        hash: '',
        threadExitTarget: { ...threadExitTarget, threadId: '$source' },
      };
      const replacement = {
        ...source,
        ...historyStack.historyPageOf(threadPath('$linked')),
        key: 'linked',
        threadExitTarget,
      };
      const opened = historyStack.advanceHistoryStack(
        historyStack.advanceHistoryStack(historyStack.emptyHistoryStack, overview, 'POP'),
        source,
        'PUSH'
      );
      const replaced = historyStack.advanceHistoryStack(opened, replacement, 'REPLACE');
      vi.spyOn(historyStack, 'currentHistoryLocation').mockReturnValue(replacement);
      vi.spyOn(historyStack, 'previousHistoryOrigin').mockImplementation((isElsewhere) =>
        historyStack.findHistoryOrigin(replaced, isElsewhere)
      );

      const { page } = mountPhoneStage('Linked thread');
      const { liveStage, under, over } = makeLiveLayers(page);
      const exit = vi.fn();
      const liveOverview = { stage: liveStage, under, over, exit };
      const isAllThreads = exitPath === '/threads/';
      const enterLiveSpaceThreadsPeek = vi.fn(() => liveOverview);
      const enterLiveAllThreadsPeek = vi.fn(() => liveOverview);
      const enterLiveRoomPeek = vi.fn();
      const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
      const go = vi.spyOn(window.history, 'go').mockImplementation(() => undefined);
      mountThreadState({
        threadId: '$linked',
        enterLiveRoomPeek,
        spaceUnderLayer: {
          hasWarmSpaceThreads: () => true,
          enterLiveSpaceThreadsPeek,
          isSpaceSlideOwningThread: () => false,
        },
        allThreadsUnderLayer: {
          enterLiveAllThreadsPeek,
          isAllThreadsSlideOwningThread: () => false,
        },
        locationState: withRoomThreadExitTargetState(undefined, {
          roomId: ROOM_ID,
          threadId: '$linked',
          exitPath,
          useHistoryBack: true,
          returnToOrigin: true,
        }),
      });

      act(() => {
        expect(runLiveHistoryBackSlide()).toBe(true);
      });
      expect(isLiveSlideActive()).toBe(true);
      expect(enterLiveAllThreadsPeek).toHaveBeenCalledTimes(isAllThreads ? 1 : 0);
      expect(enterLiveSpaceThreadsPeek).toHaveBeenCalledTimes(isAllThreads ? 0 : 1);
      expect(enterLiveRoomPeek).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
      await act(async () => {
        finishSwipeTransitions(liveStage);
      });
      expect(back).toHaveBeenCalledOnce();
      expect(go).not.toHaveBeenCalled();
      expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
      completeLiveSlideHandoff();
      expect(exit).toHaveBeenCalledWith(true);
    }
  );

  it.each([
    ['the opened card', ROOM_ID, '~draft', '$confirmed'],
    ['an inherited card in the same room', ROOM_ID, '$other', '$other'],
    ['an inherited card in a different room', '!other:example.org', '~draft', '~draft'],
  ] as const)(
    'preserves the origin and entry state for %s when confirming a local-echo root',
    (_, cardRoomId, cardThreadId, confirmedCardThreadId) => {
      const origin = {
        roomId: ROOM_ID,
        threadId: '~draft',
        exitPath: '/threads/',
        returnToOrigin: true,
        overviewCard: getCrossRoomThreadIndexKey(cardRoomId, cardThreadId),
      };
      const { rerender } = mountThreadState({
        threadId: '~draft',
        locationState: withRoomThreadExitTargetState({ existing: true }, origin),
      });
      resolvedThreadRoot.current = '$confirmed';
      rerender();
      expect(navigation.navigateRoomThread).toHaveBeenLastCalledWith(
        ROOM_ID,
        '$confirmed',
        undefined,
        {
          replace: true,
          state: {
            existing: true,
            [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
              ...origin,
              threadId: '$confirmed',
              useHistoryBack: true,
              overviewCard: getCrossRoomThreadIndexKey(cardRoomId, confirmedCardThreadId),
            },
          },
        }
      );
    }
  );

  it('does not copy location state from an unrelated local-echo exit target', () => {
    resolvedThreadRoot.current = '$confirmed';
    mountThreadState({
      threadId: '~draft',
      locationState: withRoomThreadExitTargetState(
        { existing: true },
        {
          roomId: ROOM_ID,
          threadId: '~other',
          exitPath: '/threads/',
          returnToOrigin: true,
        }
      ),
    });
    expect(navigation.navigateRoomThread).toHaveBeenLastCalledWith(
      ROOM_ID,
      '$confirmed',
      undefined,
      { replace: true }
    );
  });

  it('plays live back slide on handleExitThread with shield blocking double-tap and cancels on skipActiveLiveSlide', async () => {
    const { page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn((): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit,
    }));

    const { current } = mountThreadState({ threadId: '$thread', enterLiveRoomPeek });

    // A Back tap while the finger is dragging or the swipe is settling is consumed.
    vi.spyOn(interactiveSwipe, 'isInteractiveSwipeActive').mockReturnValueOnce(true);
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).not.toHaveBeenCalled();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // First tap starts live back slide, mounts shield, and defers leaveThread.
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);
    expect(isLiveSlideActive()).toBe(true);
    expect(liveStage.querySelector('[data-swipe-hold-shield]')).not.toBeNull();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Rapid double-tap while slide plays is blocked.
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);

    // External cancel (drawer open / Universal Link) aborts slide without firing leaveThread.
    act(() => skipActiveLiveSlide());
    expect(exit).toHaveBeenCalledWith(false);
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Normal completion invokes leaveThread in onCommit once over is offscreen.
    exit.mockClear();
    act(() => current().handleExitThread());
    await act(async () => {
      finishSwipeTransitions(liveStage);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledWith(ROOM_ID, '$thread', {
      replace: true,
    });
    completeLiveSlideHandoff();
    expect(exit).toHaveBeenCalledWith(true);
  });

  it('slides out a filling phone thread on Android hardware Back while preserving exact window.history.back(), and does not drop Back during a forward slide', async () => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const liveStage = document.createElement('div');
    const under = document.createElement('div');
    const over = document.createElement('div');
    liveStage.append(under, over);
    stage.append(liveStage);
    document.body.append(stage);
    vi.spyOn(liveStage, 'getBoundingClientRect').mockReturnValue({
      width: 390,
      height: 800,
      top: 0,
      left: 0,
      right: 390,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const historyBackSpy = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn((): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit,
    }));

    try {
      // 1. Thread opened from the room: Android Back slides and calls window.history.back().
      window.history.replaceState(
        {
          key: 'memory-entry',
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      const { current } = mountThreadState({ threadId: '$thread', enterLiveRoomPeek });

      let claimed = false;
      act(() => {
        claimed = runLiveHistoryBackSlide();
      });
      expect(claimed).toBe(true);
      expect(isLiveSlideActive()).toBe(true);
      expect(historyBackSpy).not.toHaveBeenCalled();

      await act(async () => {
        finishSwipeTransitions(liveStage);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(historyBackSpy).toHaveBeenCalledTimes(1);
      expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
      completeLiveSlideHandoff();

      // 2. When history back does not exit directly to Room/SpaceThreads (e.g. direct link), returns false.
      window.history.replaceState(null, '');
      expect(runLiveHistoryBackSlide()).toBe(false);

      // 3. Pressing Back while a forward push slide is mid-flight skips the forward slide and proceeds!
      const forwardExit = vi.fn();
      act(() => {
        playLiveSlide({
          direction: 'forward',
          stage: liveStage,
          over,
          under,
          exit: forwardExit,
        });
      });
      expect(isLiveSlideActive()).toBe(true);

      enterLiveRoomPeek.mockClear();
      act(() => current().handleExitThread());
      expect(forwardExit).toHaveBeenCalledWith(false);
      expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);
      expect(isLiveSlideActive()).toBe(true);
    } finally {
      historyBackSpy.mockRestore();
    }
  });
});
