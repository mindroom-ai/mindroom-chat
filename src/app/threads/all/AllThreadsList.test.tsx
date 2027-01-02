// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createStore } from 'jotai';
import { createClient, EventType, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindHomeserverReachability,
  createHomeserverReachability,
} from '../../matrix/client/homeserverReachability';
import {
  clearCompactLayoutOverrides,
  stubColumnLayout,
  stubCompactLayout,
  stubVisibleCompactCard,
  tickFrames,
} from '../overview/compactBlocks.test.shared';
import { resetCacheStoreForTesting } from '../../event-store/cache/db/cacheStoreDb';
import { ALL_THREADS_LOCATION_ROOM } from '../../event-store/cache/db/cacheStoreThreadFacts';
import {
  captureCacheStoreWriteLease,
  loadAllThreadsCheckpoint,
  saveAllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import {
  effectiveIgnoredThreadsAtom,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../../preferences/roamingIgnoredThreads';
import { requestOverviewCardReturn, useHistoryStackRecorder } from '../../routes/historyStack';
import { runShortcut } from '../../shortcuts/useShortcut';
import { getCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';
import { getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import { threadIgnoreUndoAtom } from '../ignore/threadIgnoreUndo';
import { focusCompactCard } from '../overview/compactCardKeys';
import type { CompactThreadSection } from '../overview/compactThreadSections';
import {
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
  settlePendingThreadTags,
} from '../tags/threadTagPending';
import { ALL_THREADS_TEST_USER_ID as ME, makeSpaceThreadEntry } from './allThreads.test.shared';
import { checkpointLocation, scrollSnapshot } from './allThreadsCheckpointWindow';
import type { AllThreadsListProps } from './AllThreadsList';
import { renderAllThreadsList, stubSectionControls } from './test-utils/renderAllThreadsList';

const ROOM_A = '!eng:example.org';
const ROOM_B = '!des:example.org';
const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 29, 13).getTime();

const makeEntry = (
  roomId: string,
  threadRootId: string,
  summaryText: string,
  lastActivityTs: number,
  extra?: Partial<Parameters<typeof makeSpaceThreadEntry>[0]>
) =>
  makeSpaceThreadEntry({
    roomId,
    roomName: roomId === ROOM_A ? 'Engineering' : 'Design',
    threadRootId,
    summaryText,
    lastActivityTs,
    ...extra,
  });

const coldBackEntries = () =>
  Array.from({ length: 144 }, (_, i) =>
    makeEntry(i < 48 ? ROOM_B : ROOM_A, `$${i}`, `Thread ${i}`, NOW - i)
  );

const renderList = (
  entries: readonly ReturnType<typeof makeSpaceThreadEntry>[],
  overrides: Partial<AllThreadsListProps> = {}
) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const roomA = new Room(ROOM_A, mx, ME, { timelineSupport: true });
  const roomB = new Room(ROOM_B, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(roomA);
  mx.store.storeRoom(roomB);
  roomA.name = 'Engineering';
  roomB.name = 'Design';
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, { userId: ME, rooms: {} });
  store.set(pendingIgnoredThreadsAtom, { userId: ME, deviceId: 'workshop', edits: {} });
  const view = renderAllThreadsList({
    mx,
    rooms: [roomA, roomB],
    entries,
    store,
    props: { snoozeNow: NOW, scrollMemoryKey: 'all-threads', ...overrides },
  });
  return { ...view, mx };
};

const bandAndCardOrder = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-time-band], [data-compact-section], [data-scroll-anchor]'
    ),
    (node) => node.dataset.timeBand ?? node.dataset.compactSection ?? node.dataset.scrollAnchor
  );

const pendingRestore = { firstReadPending: true, countPending: true, isSettled: false };
const settledRestore = { firstReadPending: false, countPending: false, isSettled: true };

function RecordHistory() {
  useHistoryStackRecorder(ME);
  return null;
}

let restoreColumns: () => void;
beforeEach(() => {
  restoreColumns = stubColumnLayout();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});

afterEach(() => {
  cleanup();
  restoreColumns();
  resetPendingThreadTagsForTests();
  vi.restoreAllMocks();
  clearCompactLayoutOverrides();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AllThreadsList', () => {
  it.each([
    { settled: true, wheel: false, restore: false },
    { settled: false, wheel: false, restore: true },
    { settled: false, wheel: true, restore: false },
  ])('bounds a missing keyboard return (settled: $settled, wheel: $wheel)', (testCase) => {
    const { settled, wheel, restore } = testCase;
    vi.useFakeTimers();
    stubCompactLayout({ viewAttr: 'data-space-threads-list' });
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const origin = makeEntry(ROOM_A, '$origin', 'Origin card', NOW);
    render(
      <MemoryRouter initialEntries={[{ pathname: '/threads/room', key: 'open-thread' }]}>
        <RecordHistory />
      </MemoryRouter>
    ).unmount();
    requestOverviewCardReturn(mx, '/threads/', origin.key);
    const view = renderAllThreadsList({
      mx,
      rooms: [new Room(ROOM_A, mx, ME)],
      entries: [origin],
      initialPath: '/threads/',
      props: { scrollMemoryKey: 'all-threads', entryKeys: [], isSettled: settled },
    });
    if (wheel) fireEvent.wheel(view.container.querySelector('[data-space-threads-list]')!);
    view.rerenderProps({ entryKeys: [origin.key], isSettled: true });
    const card = screen.getByRole('button', { name: /^Open thread: Origin card/ });
    stubVisibleCompactCard(card);
    tickFrames(12);
    expect(document.activeElement).toBe(restore ? card : document.body);
  });

  it('keeps warm Back placement when the checkpoint starts reporting the viewport', () => {
    vi.useFakeTimers();
    const layout = stubCompactLayout({ viewAttr: 'data-space-threads-list', clampScrollTop: true });
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const entries = Array.from({ length: 6 }, (_, i) =>
      makeEntry(ROOM_A, `$${i}`, `Thread ${i}`, NOW - i)
    );
    const scrollMemoryKey = '!space:example.org';
    const saved = {
      scrollTop: 150,
      anchors: [{ key: entries[1]!.key, offset: -50 }],
    };
    const scrollMemory = new Map([[scrollMemoryKey, saved]]);
    const path = `/${encodeURIComponent(scrollMemoryKey)}/threads`;
    render(
      <MemoryRouter initialEntries={[{ pathname: '/threads/room', key: 'open-thread' }]}>
        <RecordHistory />
      </MemoryRouter>
    ).unmount();
    requestOverviewCardReturn(mx, path, entries[1]!.key);
    const { container, rerenderProps, unmount } = renderAllThreadsList({
      mx,
      rooms: [new Room(ROOM_A, mx, ME)],
      entries,
      initialPath: path,
      props: { scrollMemory, scrollMemoryKey, onViewport: undefined },
    });
    tickFrames(12);
    const list = container.querySelector('[data-space-threads-list]');
    expect(layout.scrollTop).toBe(saved.scrollTop);

    const onViewport = vi.fn();
    rerenderProps({ onViewport });
    tickFrames(12);
    expect(container.querySelector('[data-space-threads-list]')).toBe(list);
    expect(onViewport).not.toHaveBeenCalledWith(expect.anything(), true);
    expect(layout.scrollTop).toBe(saved.scrollTop);
    // A spurious departure would overwrite the saved position even with no checkpoint callback.
    expect(scrollMemory.get(scrollMemoryKey)).toBe(saved);

    unmount();
    const departure = scrollMemory.get(scrollMemoryKey);
    expect(departure).toMatchObject({ scrollTop: saved.scrollTop });
    expect(onViewport).toHaveBeenLastCalledWith(departure, true);
  });

  it('shows the filtered Open hint but gives a truly empty list to the notice', () => {
    const done = makeEntry(ROOM_A, '$done', 'Done thread', NOW, { isResolved: true });
    const { container, rerenderProps } = renderList([done], {
      sections: [
        { id: 'needsYou', rootIds: [] },
        { id: 'done', rootIds: [done.key] },
      ],
      emptyNeedsYouFiltered: true,
    });
    expect(container.querySelector('[data-compact-section-empty="needsYou"]')?.textContent).toBe(
      'No matching threads'
    );
    fireEvent.pointerEnter(screen.getByText('Done thread'));
    rerenderProps({ entryKeys: [], sections: [], emptyKey: 'no-matching' });
    expect(container.querySelector('[data-space-threads-empty="no-matching"]')).not.toBeNull();
    expect(container.querySelector('[data-compact-section]')).toBeNull();
  });

  it.each(['$60', '$gone'])('places a cold list offline before exposing it (%s)', async (id) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const offline = createHomeserverReachability(
      vi.fn().mockRejectedValue(new TypeError('offline')),
      mx.baseUrl
    );
    bindHomeserverReachability(mx, offline);
    await expect(offline.fetchFn('/sync')).rejects.toThrow('offline');
    await vi.waitFor(() => expect(offline.isUnreachable()).toBe(true));
    vi.useFakeTimers();
    const layout = stubCompactLayout({ viewAttr: 'data-space-threads-list', clampScrollTop: true });
    const entries = Array.from({ length: 120 }, (_, i) =>
      makeEntry(ROOM_A, `$${i}`, `Thread ${i}`, NOW - i)
    );
    const onViewport = vi.fn<NonNullable<AllThreadsListProps['onViewport']>>();
    const { container, rerenderProps, shellOf } = renderAllThreadsList({
      mx,
      rooms: [new Room(ROOM_A, mx, ME)],
      entries: [],
      props: { appWide: true, isSettled: false, onViewport },
    });
    rerenderProps({
      entryKeys: entries.map(({ key }) => key),
      entryByKey: new Map(entries.map((entry) => [entry.key, entry])),
      checkpointRestored: true,
      scrollMemory: new Map([
        [
          '!space:example.org',
          {
            scrollTop: 6000,
            anchors: [{ key: getCrossRoomThreadIndexKey(ROOM_A, id), offset: 0 }],
          },
        ],
      ]),
    });
    const view = container.querySelector('[data-space-threads-list]')!;
    expect(layout.scrollTop).toBe(0);
    expect(view.hasAttribute('inert')).toBe(true);
    for (let frame = 0; frame < 16 && view.hasAttribute('inert'); frame += 1) tickFrames(1);
    expect(view.hasAttribute('inert')).toBe(false);
    const expectPlacement = () => {
      // A named card can use estimates above it; only the deleted card needs the exact old pixel.
      if (id === '$gone') expect(layout.scrollTop).toBe(6000);
      expect(shellOf(ROOM_A, '$60').getBoundingClientRect().top).toBe(0);
    };
    expectPlacement();
    tickFrames(16);
    expect(onViewport.mock.calls[0]?.[0].anchors[0]).toEqual({
      key: entries[60]!.key,
      offset: 0,
      index: 60,
    });
    expectPlacement();
  });

  it.each(['legacy', 'ranked'] as const)(
    'keeps an intact %s Back window when its first card grows',
    (kind) => {
      vi.useFakeTimers();
      const layout = stubCompactLayout({
        viewAttr: 'data-space-threads-list',
        clampScrollTop: true,
        cardHeight: (id) => {
          if (id === '$96') return 220;
          return id === '$97' ? 150 : 120;
        },
      });
      const entries = coldBackEntries();
      const onRoomMounted = vi.fn();
      const { shellOf } = renderList(entries, {
        appWide: true,
        checkpointRestored: true,
        onRoomMounted,
        scrollMemory: new Map([
          [
            'all-threads',
            {
              scrollTop: 96 * 120,
              anchors: [96, 97].map((i) => ({
                key: entries[i]!.key,
                offset: (i - 96) * 150,
                ...(kind === 'ranked' && { index: i }),
              })),
            },
          ],
        ]),
      });
      tickFrames(16);
      expect(shellOf(ROOM_A, '$96').getBoundingClientRect().top).toBe(0);
      if (kind === 'ranked') expect(onRoomMounted).not.toHaveBeenCalledWith(ROOM_B);
      layout.resize();
      expect(shellOf(ROOM_A, '$96').getBoundingClientRect().top).toBe(0);
    }
  );

  it.each(['move a name', 'remove every name'] as const)(
    'cold Back uses a provisional checkpoint when we %s',
    async (change) => {
      vi.useFakeTimers();
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('IDBKeyRange', IDBKeyRange);
      const layout = stubCompactLayout({
        viewAttr: 'data-space-threads-list',
        clampScrollTop: true,
        cardHeight: (id) => (id === '$96' || id === '$97' ? 150 : 144),
      });
      const entries = coldBackEntries();
      const session = 'ordinal-checkpoint';
      const lease = captureCacheStoreWriteLease(session, ALL_THREADS_LOCATION_ROOM);
      let saved: Promise<boolean> | undefined;
      try {
        const first = renderList(entries, {
          appWide: true,
          onViewport: (snapshot, departing) => {
            if (departing) saved = saveAllThreadsLocation(lease, checkpointLocation(snapshot));
          },
        });
        const view = first.container.querySelector<HTMLElement>('[data-space-threads-list]')!;
        tickFrames(4);
        layout.scroll(view, 96 * 96 + 24 * (144 - 96));
        tickFrames(4);
        const inset = change === 'remove every name' ? 20 : 0;
        layout.scroll(
          view,
          view.scrollTop + first.shellOf(ROOM_A, '$96').getBoundingClientRect().top + inset
        );
        tickFrames(4);
        vi.useRealTimers();
        first.unmount();
        expect(await saved).toBe(true);
        const { location } = await loadAllThreadsCheckpoint(session, [ROOM_A, ROOM_B]);
        expect(location?.anchors).toEqual([
          { roomId: ROOM_A, rootId: '$96', offset: -inset || 0, index: 96 },
          { roomId: ROOM_A, rootId: '$97', offset: 150 - inset, index: 97 },
          ...(inset ? [{ roomId: ROOM_A, rootId: '$98', offset: 300 - inset, index: 98 }] : []),
        ]);
        const reordered = entries.filter(({ threadRootId }) =>
          change === 'move a name'
            ? threadRootId !== '$97'
            : !location!.anchors.some(({ rootId }) => threadRootId === rootId)
        );
        const expected = reordered[96]!.threadRootId;
        if (change === 'move a name') {
          const moveTo = Math.round((location!.scrollTop + 150) / 144);
          expect(moveTo).toBeLessThan(94);
          // The exact pixel vote favors the moved card even though the first card barely moves.
          expect(Math.abs(moveTo * 144 - 150 - location!.scrollTop)).toBeLessThan(
            Math.abs(95 * 144 + 150 - location!.scrollTop)
          );
          reordered.splice(moveTo, 0, entries[97]!);
        }
        const snapshot = scrollSnapshot(
          location!,
          new Map([[ROOM_A, first.roomsById.get(ROOM_A)!.room]])
        );
        vi.useFakeTimers();
        layout.scrollTop = 0;
        const onRoomMounted = vi.fn();
        const back = renderList(reordered, {
          appWide: true,
          checkpointRestored: true,
          scrollMemory: new Map([['all-threads', snapshot]]),
          onRoomMounted,
        });
        tickFrames(16);
        expect(back.shellOf(ROOM_A, expected)?.getBoundingClientRect().top).toBe(-inset || 0);
        expect(onRoomMounted).not.toHaveBeenCalledWith(ROOM_B);
      } finally {
        resetCacheStoreForTesting();
      }
    }
  );

  it.each([
    { change: 'none', scroll: false },
    { change: 'none', scroll: true },
    { change: 'prepend', scroll: false },
    { change: 'prepend', scroll: true },
    { change: 'reply', scroll: false },
  ])(
    'keeps the reader in place before a late Back name ($change, reader scroll: $scroll)',
    ({ change, scroll }) => {
      vi.useFakeTimers();
      const layout = stubCompactLayout({
        viewAttr: 'data-space-threads-list',
        clampScrollTop: true,
        cardHeight: () => 96,
      });
      const entries = coldBackEntries();
      const named = entries[96]!;
      const initial = entries.filter(({ key }) => key !== named.key);
      const offset = -20;
      const back = renderList(initial, {
        ...pendingRestore,
        appWide: true,
        checkpointRestored: true,
        onViewport: vi.fn(),
        scrollMemory: new Map([
          [
            'all-threads',
            { scrollTop: 96 * 96 - offset, anchors: [{ key: named.key, offset, index: 96 }] },
          ],
        ]),
      });
      tickFrames(16);
      const top = (id: string) => back.shellOf(ROOM_A, id).getBoundingClientRect().top;
      expect(back.shellOf(ROOM_A, '$96')).toBeNull();
      expect(top('$97')).toBe(offset);

      const replied = change === 'reply' ? entries[100] : undefined;
      const prefix = replied
        ? [{ ...replied, lastActivityTs: NOW + 1 }]
        : change === 'prepend'
          ? [makeEntry(ROOM_A, '$new', 'New thread', NOW + 1)]
          : [];
      const show = (shown: typeof entries) => {
        const live = [...prefix, ...shown.filter(({ key }) => key !== replied?.key)];
        back.rerenderProps({
          entryKeys: live.map(({ key }) => key),
          entryByKey: new Map(live.map((entry) => [entry.key, entry])),
        });
        // Moving a row to the front need not change the content size or deliver a resize.
        if (!replied) act(() => layout.resize());
        tickFrames(8);
      };
      if (prefix.length) {
        show(initial);
        expect.soft(top('$97')).toBe(offset);
      }
      if (scroll) {
        const view = back.container.querySelector<HTMLElement>('[data-space-threads-list]')!;
        fireEvent.wheel(view, { deltaY: 20 });
        layout.scroll(view, layout.scrollTop + 20);
        expect(top('$97')).toBe(offset - 20);
      }

      show(entries);
      if (scroll || replied) {
        const readerOffset = offset - (scroll ? 20 : 0);
        expect(top('$97')).toBe(readerOffset);
        expect(top('$96')).toBe(readerOffset - 96);
      } else expect(top('$96')).toBe(offset);
    }
  );

  it.each([96, 97])('reveals the last card before card End in a %i-card list', (count) => {
    vi.useFakeTimers();
    const layout = stubCompactLayout({
      viewAttr: 'data-space-threads-list',
      clampScrollTop: true,
      clientHeight: 800,
      cardHeight: () => 101,
    });
    const entries = coldBackEntries().slice(0, count);
    const { container, shellOf } = renderList(entries, { appWide: true });
    tickFrames(8);
    const view = container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    const first = shellOf(ROOM_B, '$0').querySelector<HTMLButtonElement>(
      'button[data-thread-root-id]'
    )!;
    const id = entries.at(-1)!.threadRootId;
    expect(shellOf(ROOM_A, id)).toBeNull();
    const nativeFocus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (
      this: HTMLElement,
      options?: FocusOptions
    ) {
      nativeFocus.call(this, options);
      // jsdom does not scroll a newly focused button into the viewport.
      if (this.dataset.threadRootId === id && !options?.preventScroll) {
        const bottom = shellOf(ROOM_A, id).getBoundingClientRect().bottom;
        view.scrollTop += Math.max(0, bottom - view.clientHeight);
      }
    });
    act(() => first.focus());
    fireEvent.keyDown(first, { key: 'End' });
    layout.scroll(view, view.scrollTop);
    tickFrames(8);
    const last = shellOf(ROOM_A, id);
    expect(document.activeElement).toBe(last.querySelector('button[data-thread-root-id]'));
    expect(last.getBoundingClientRect().bottom).toBe(view.clientHeight);
  });

  it.each([
    ['view', 'plain'],
    ['section', 'plain'],
    ['action', 'plain'],
    ['section', 'mac'],
    ['section', 'linux'],
    ['card', 'mac'],
    ['scrollbar', 'linux'],
  ] as const)('handles projected scroll-to-end (%s, %s)', (from, gesture) => {
    const apple = gesture === 'mac';
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(apple ? 'MacIntel' : 'Linux x86_64');
    const macEnd = { key: 'ArrowDown', metaKey: true };
    const linuxEnd = { key: 'End', ctrlKey: true };
    const end = gesture === 'plain' ? { key: 'End' } : apple ? macEnd : linuxEnd;
    vi.useFakeTimers();
    stubCompactLayout({
      viewAttr: 'data-space-threads-list',
      clampScrollTop: true,
      clientHeight: 800,
      cardHeight: (id) => (Number(id.slice(1)) < 28 ? 96 : 140),
    });
    const entries = coldBackEntries().slice(0, 104);
    const { container, shellOf } = renderList(entries, {
      appWide: true,
      sections: [{ id: 'needsYou', rootIds: entries.map(({ key }) => key) }],
    });
    tickFrames(8);
    const view = container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    const toggle = view.querySelector<HTMLButtonElement>('[data-compact-section] button')!;
    const target = {
      view,
      section: toggle,
      action: view.querySelector<HTMLButtonElement>('[data-compact-thread-more]')!,
      card: view.querySelector<HTMLButtonElement>('button[data-thread-root-id]')!,
      scrollbar: view.querySelector<HTMLElement>(':scope > [role="scrollbar"]')!,
    }[from];
    act(() => target.focus());

    expect(shellOf(ROOM_A, '$103')).toBeNull();
    expect(fireEvent.keyDown(target, { ...end, shiftKey: true })).toBe(true);
    if (gesture !== 'plain') {
      for (const keys of [
        apple ? linuxEnd : macEnd,
        { ...end, altKey: true },
        { ...end, metaKey: true, ctrlKey: true },
        { ...end, isComposing: true },
      ])
        expect(fireEvent.keyDown(target, keys)).toBe(true);
    }
    target.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    expect(fireEvent.keyDown(target, end)).toBe(false);
    const nested = document.createElement('div');
    nested.innerHTML =
      '<input><div role="menu"><button type="button">Menu action</button></div>' +
      '<div style="overflow-y: auto"><button type="button">Nested scroll action</button></div>';
    toggle.parentElement!.append(nested);
    for (const control of nested.querySelectorAll<HTMLElement>('input, button')) {
      act(() => control.focus());
      expect(fireEvent.keyDown(control, end)).toBe(true);
    }
    nested.remove();
    expect(view.scrollTop).toBe(0);

    act(() => target.focus());
    expect.soft(fireEvent.keyDown(target, end)).toBe(false);
    expect.soft(view.scrollTop).toBe(view.scrollHeight - view.clientHeight);
    expect(shellOf(ROOM_A, '$103')?.getBoundingClientRect().bottom).toBe(view.clientHeight);
    expect(document.activeElement).toBe(target);
  });

  it.each(['plain', 'linux'] as const)("leaves exact lists' End alone (%s)", (gesture) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    vi.useFakeTimers();
    stubCompactLayout({
      viewAttr: 'data-space-threads-list',
      clampScrollTop: true,
      clientHeight: 800,
      cardHeight: () => 96,
    });
    const entries = coldBackEntries().slice(0, 12);
    const { container } = renderList(entries, {
      appWide: false,
      sections: [{ id: 'needsYou', rootIds: entries.map(({ key }) => key) }],
    });
    tickFrames(8);
    const view = container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    const toggle = view.querySelector<HTMLButtonElement>('[data-compact-section] button')!;
    act(() => toggle.focus());
    const end = { key: 'End', ctrlKey: gesture === 'linux' };
    expect(fireEvent.keyDown(toggle, end)).toBe(true);
    expect(view.scrollTop).toBe(0);
  });

  it('saves the committed ordinals when reordering and departing in one commit', () => {
    vi.useFakeTimers();
    const layout = stubCompactLayout({
      viewAttr: 'data-space-threads-list',
      clampScrollTop: true,
      clientHeight: 80,
      rowHeight: () => 40,
    });
    const entries = coldBackEntries().slice(48, 60);
    const onViewport = vi.fn<NonNullable<AllThreadsListProps['onViewport']>>();
    const list = renderList(entries, { appWide: true, onViewport });
    const view = list.container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    layout.scroll(view, 120);
    const keys = entries.map(({ key }) => key);
    keys.splice(3, 0, keys.splice(8, 1)[0]!);
    list.rerenderProps({ entryKeys: keys, onViewport: undefined });
    expect(onViewport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        anchors: [
          { key: entries[8]!.key, offset: 0, index: 3 },
          { key: entries[3]!.key, offset: 40, index: 4 },
        ],
      }),
      true
    );
  });

  it('does not measure untouched offscreen cards on an offline launch or after reconnecting', async () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
    const connection = createHomeserverReachability(fetch, mx.baseUrl);
    bindHomeserverReachability(mx, connection);
    await expect(connection.fetchFn('/sync')).rejects.toThrow('offline');
    await vi.waitFor(() => expect(connection.isUnreachable()).toBe(true));
    vi.useFakeTimers();
    stubCompactLayout({ viewAttr: 'data-space-threads-list' });
    const onRoomMounted = vi.fn();
    const { container } = renderAllThreadsList({
      mx,
      rooms: [new Room(ROOM_A, mx, ME), new Room(ROOM_B, mx, ME)],
      entries: Array.from({ length: 120 }, (_, i) =>
        makeEntry(i < 84 ? ROOM_A : ROOM_B, `$${i}`, `Thread ${i}`, NOW - i)
      ),
      props: { appWide: true, onRoomMounted },
    });
    tickFrames(16);
    expect(onRoomMounted).not.toHaveBeenCalledWith(ROOM_B);
    fetch.mockResolvedValue(new Response());
    await act(() => connection.fetchFn('/sync'));
    expect(connection.isUnreachable()).toBe(false);
    tickFrames(16);
    expect(onRoomMounted).not.toHaveBeenCalledWith(ROOM_B);
    expect(
      container.querySelector('[data-space-threads-list]')?.getAttribute('data-compact-card-count')
    ).toBe('120');
  });

  it('adds space when a previously missing SDK room arrives without changing its records', () => {
    vi.useFakeTimers();
    stubCompactLayout({ viewAttr: 'data-space-threads-list', clampScrollTop: true });
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const entries = Array.from({ length: 120 }, (_, i) =>
      makeEntry(i === 100 ? ROOM_B : ROOM_A, `$${i}`, `Thread ${i}`, NOW - i)
    );
    const { container, rerenderProps, roomsById, shellOf } = renderAllThreadsList({
      mx,
      rooms: [new Room(ROOM_A, mx, ME)],
      entries,
      props: { appWide: true },
    });
    tickFrames(16);
    const view = container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    const before = view.scrollHeight;
    const room = new Room(ROOM_B, mx, ME);
    rerenderProps({
      roomsById: new Map([...roomsById, [ROOM_B, { room, name: room.name, kind: 'room' }]]),
    });
    tickFrames(4);
    expect(view.scrollHeight - before).toBeGreaterThanOrEqual(96);
    expect(shellOf(ROOM_B, '$100')).toBeNull();
  });

  it.each([8, 60])('defers warm Space Back during a press (%i provisional cards)', (liveCount) => {
    vi.useFakeTimers();
    const layout = stubCompactLayout({ viewAttr: 'data-space-threads-list', clampScrollTop: true });
    const live = Array.from({ length: liveCount }, (_, i) =>
      makeEntry(ROOM_A, `$live${i}`, `Live thread ${i}`, NOW - i)
    );
    const cached = Array.from({ length: 4 }, (_, i) =>
      makeEntry(ROOM_A, `$cached${i}`, `Cached thread ${i}`, NOW - 100 - i)
    );
    const entries = [...live, ...cached];
    const scrollMemory: AllThreadsListProps['scrollMemory'] = new Map();
    const props = { scrollMemory, scrollMemoryKey: '!space:example.org' };
    const restored = { ...settledRestore, checkpointRestored: true };
    const first = renderList(entries, { ...props, ...restored, onViewport: vi.fn() });
    const savedTop = liveCount * 100 + 50;
    tickFrames(8);
    layout.scroll(first.container.querySelector('[data-space-threads-list]')!, savedTop);
    first.unmount();
    expect(scrollMemory.get(props.scrollMemoryKey)?.anchors.map(({ key }) => key)).toEqual(
      cached.map(({ key }) => key)
    );

    layout.scrollTop = 0;
    const back = renderList(live, { ...props, ...pendingRestore });
    const pressed = back.shellOf(ROOM_A, '$live2');
    const card = pressed.querySelector('[data-thread-root-id]')!;
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    const before = pressed.getBoundingClientRect().top;
    const neighbor = back.shellOf(ROOM_A, '$live0');
    expect(neighbor).not.toBeNull();
    fireEvent.pointerDown(card, pointer);
    back.rerenderProps({
      ...restored,
      entryKeys: entries.map(({ key }) => key),
      entryByKey: new Map(entries.map((entry) => [entry.key, entry])),
      onViewport: vi.fn(),
    });
    expect(back.shellOf(ROOM_A, '$live2')).toBe(pressed);
    expect(back.shellOf(ROOM_A, '$live0')).toBe(neighbor);
    expect(back.container.querySelector('[data-space-threads-list]')!.hasAttribute('inert')).toBe(
      false
    );
    expect(pressed.getBoundingClientRect().top).toBe(before);
    expect(layout.scrollTop).toBe(0);

    fireEvent.pointerUp(card, pointer);
    fireEvent.click(card);
    expect(back.onOpenThread).toHaveBeenCalledExactlyOnceWith(
      ROOM_A,
      '$live2',
      live.map(({ roomId, threadRootId }) => ({ roomId, threadId: threadRootId }))
    );
    fireEvent.pointerLeave(card, pointer);
    expect(layout.scrollTop).toBe(savedTop);
    expect(back.shellOf(ROOM_A, '$cached0').getBoundingClientRect().top).toBe(-50);
  });

  it('saves a provisional Space scroll position when opening a card before restore', () => {
    vi.useFakeTimers();
    const layout = stubCompactLayout({ viewAttr: 'data-space-threads-list', clampScrollTop: true });
    const entries = Array.from({ length: 6 }, (_, i) =>
      makeEntry(ROOM_A, `$live${i}`, `Live thread ${i}`, NOW - i)
    );
    const scrollMemory: AllThreadsListProps['scrollMemory'] = new Map();
    const scrollMemoryKey = '!space:example.org';
    const onOpenThread = vi.fn();
    const first = renderList(entries, {
      scrollMemory,
      scrollMemoryKey,
      onOpenThread,
      ...pendingRestore,
    });
    onOpenThread.mockImplementation(() => first.unmount());
    layout.scroll(first.container.querySelector('[data-space-threads-list]')!, 150);
    const card = screen.getByRole('button', { name: /Live thread 2/ });
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    fireEvent.pointerDown(card, pointer);
    fireEvent.pointerUp(card, pointer);
    fireEvent.click(card);
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(
      ROOM_A,
      '$live2',
      entries.map(({ roomId, threadRootId }) => ({ roomId, threadId: threadRootId }))
    );
    expect(scrollMemory.get(scrollMemoryKey)).toMatchObject({ scrollTop: 150 });
    expect(scrollMemory.get(scrollMemoryKey)?.anchors.map(({ key }) => key)).toEqual(
      entries.slice(1, 5).map(({ key }) => key)
    );
  });

  it('ignores in a read-only room, focuses the next card, and lets Show restore the thread', () => {
    const first = makeEntry(ROOM_A, '$herbs', 'Potting herbs', NOW - 1000);
    const second = makeEntry(ROOM_B, '$seedlings', 'Watering seedlings', NOW);
    const { store, rerenderProps } = renderList([first, second]);
    const ignore = screen.getAllByRole('button', { name: 'Not for me' })[0]!;
    expect(ignore.getAttribute('data-compact-thread-ignore')).toBe('true');
    act(() => ignore.focus());
    fireEvent.click(ignore);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Watering seedlings/ }));
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]?.[first.threadRootId]).toEqual({
      ignored_at: NOW,
      watermark_ts: first.lastActivityTs,
    });
    expect(store.get(threadIgnoreUndoAtom)).toEqual({
      roomId: ROOM_A,
      threadRootId: first.threadRootId,
    });

    const ignored = {
      ...first,
      threadRecord: {
        ...first.threadRecord,
        status: { ...first.threadRecord.status, isIgnored: true },
      },
    };
    rerenderProps({
      ignoredFilter: 'any',
      entryByKey: new Map([
        [first.key, ignored],
        [second.key, second],
      ]),
    });
    const card = screen.getByRole('button', { name: /Potting herbs.*Ignored$/ });
    expect(card.getAttribute('data-thread-ignored')).toBe('true');
    expect(card.querySelector('[data-compact-card-ignored-badge="true"]')?.textContent).toBe(
      'Ignored'
    );
    const show = screen.getByRole('button', { name: 'Stop ignoring' });
    act(() => show.focus());
    fireEvent.click(show);
    expect(document.activeElement).toBe(show);
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]).toBeUndefined();
  });

  it('does not offer Undo when the ignore account is unbound', () => {
    const thread = makeEntry(ROOM_A, '$herbs', 'Potting herbs', NOW);
    const { store } = renderList([thread]);
    act(() => store.set(ignoredThreadsAccountAtom, undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Not for me' }));
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]).toBeUndefined();
    expect(store.get(threadIgnoreUndoAtom)).toBeUndefined();
  });

  it('holds activity order while hovering or pressing, but not on keyboard focus', () => {
    const first = makeEntry(ROOM_A, '$a', 'First card', NOW);
    const second = makeEntry(ROOM_B, '$b', 'Second card', NOW - 1000);
    const { container, rerenderProps, shellOf } = renderList([first, second]);
    const a = shellOf(ROOM_A, '$a').querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
    const order = () => bandAndCardOrder(container);

    fireEvent.pointerEnter(a, { pointerType: 'mouse' });
    rerenderProps({ entryKeys: [second.key, first.key] });
    expect(order()).toEqual(['$a', '$b']);
    fireEvent.pointerLeave(a, { pointerType: 'mouse' });
    expect(order()).toEqual(['$b', '$a']);

    fireEvent.pointerDown(a, { isPrimary: true, pointerType: 'mouse' });
    rerenderProps({ entryKeys: [first.key, second.key] });
    expect(order()).toEqual(['$b', '$a']);
    fireEvent.pointerUp(a, { pointerType: 'mouse' });
    fireEvent.click(a);
    expect(order()).toEqual(['$b', '$a']);
    fireEvent.pointerLeave(a, { pointerType: 'mouse' });
    expect(order()).toEqual(['$a', '$b']);

    const b = shellOf(ROOM_B, '$b').querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
    act(() => void focusCompactCard(b));
    rerenderProps({ entryKeys: [second.key, first.key] });
    expect(order()).toEqual(['$b', '$a']);
    expect(document.activeElement).toBe(b);
  });

  it.each([
    ['List', 'press'],
    ['Group', 'hover'],
    ['Columns', 'press'],
  ] as const)('keeps the card in place while restoring %s during a %s', (layout, gesture) => {
    const shown = makeEntry(ROOM_A, '$shown', 'Provisional thread', NOW - 2);
    const removed = makeEntry(ROOM_A, '$removed', 'Removed thread', NOW - 3);
    const cached = makeEntry(ROOM_B, '$cached', 'Newly restored thread', NOW - 1);
    const earlierBucket = makeEntry(ROOM_B, '$earlier', 'Earlier section thread', NOW);
    const sectionProps = (sections: CompactThreadSection[]) =>
      layout === 'List' ? {} : { sections };
    const { container, onOpenThread, rerenderProps } = renderList([shown, removed], {
      columns: layout === 'Columns',
      ...sectionProps([{ id: 'working', rootIds: [shown.key, removed.key] }]),
      ...pendingRestore,
    });
    const roots = () =>
      Array.from(container.querySelectorAll('[data-scroll-anchor]:not([inert])'), (node) =>
        node.getAttribute('data-scroll-anchor')
      );
    const card = screen.getByRole('button', { name: /Provisional thread/ });
    const pointer = { pointerType: 'mouse', pointerId: 1 };
    if (gesture === 'press') fireEvent.pointerDown(card, { ...pointer, isPrimary: true });
    else fireEvent.pointerMove(card, pointer);
    const entries = [earlierBucket, cached, shown];
    rerenderProps({
      entryKeys: entries.map(({ key }) => key),
      entryByKey: new Map(entries.map((entry) => [entry.key, entry])),
      ...sectionProps([
        { id: 'needsYou', rootIds: [earlierBucket.key] },
        { id: 'working', rootIds: [cached.key, shown.key] },
      ]),
      ...settledRestore,
    });
    expect(roots()).toEqual(['$shown']);
    if (gesture === 'press') fireEvent.pointerUp(card, pointer);
    fireEvent.click(card);
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(ROOM_A, '$shown', [
      { roomId: ROOM_A, threadId: '$shown' },
    ]);
    fireEvent.pointerLeave(card, pointer);
    expect(roots()).toEqual(['$earlier', '$cached', '$shown']);
  });

  it('defers the empty Open hint through a Space Group press', () => {
    const working = makeEntry(ROOM_A, '$working', 'Working thread', NOW, { isStreaming: true });
    const { container, rerenderProps } = renderList([working], {
      sections: [
        { id: 'needsYou', rootIds: [] },
        { id: 'working', rootIds: [working.key] },
      ],
      ...pendingRestore,
    });
    const card = screen.getByRole('button', { name: /Working thread/ });
    const pointer = { pointerId: 1, pointerType: 'touch', isPrimary: true };
    expect(screen.queryByText('No open threads')).toBeNull();
    fireEvent.pointerDown(card, pointer);
    expect(container.querySelector('[data-order-held="true"]')).not.toBeNull();
    rerenderProps(settledRestore);
    expect(container.querySelector('[data-workflow-count="working"]')?.textContent).toBe('1');
    expect(screen.queryByText('No open threads')).toBeNull();
    fireEvent.pointerUp(card, pointer);
    fireEvent.click(card);
    expect(screen.getByText('No open threads')).toBeTruthy();
  });

  it('keeps a room-qualified tag bypass until the coalesced section move commits', () => {
    const a = makeEntry(ROOM_A, '$shared', 'First card', NOW);
    const b = makeEntry(ROOM_B, '$shared', 'Second card', NOW - 1000);
    const c = makeEntry(ROOM_A, '$other', 'Untouched card', NOW - 2000);
    const { container, mx, rerenderProps, shellOf } = renderList([a, b, c], {
      sections: [{ id: 'needsYou', rootIds: [a.key, b.key, c.key] }],
    });
    const cards = () => [...container.querySelectorAll('[data-scroll-anchor]')];
    const pointer = { pointerType: 'mouse' };
    const hover = () => fireEvent.pointerMove(shellOf(ROOM_A, '$shared'), pointer);
    const leave = () => fireEvent.pointerLeave(shellOf(ROOM_A, '$shared'), pointer);
    hover();
    const resolved = { set_by: ME, set_at: new Date(NOW).toISOString() };
    const roomB = mx.getRoom(ROOM_B)!;
    act(() => setPendingThreadTag(roomB, '$shared', 'resolved', resolved));
    // The pending tag renders before the cross-room index publishes the new sections.
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_B, '$shared'),
      shellOf(ROOM_A, '$other'),
    ]);
    rerenderProps({
      sections: [
        { id: 'needsYou', rootIds: [c.key, a.key] },
        { id: 'done', rootIds: [b.key] },
      ],
    });
    expect(bandAndCardOrder(container)).toEqual([
      'needsYou',
      '$shared',
      '$other',
      'done',
      '$shared',
    ]);
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_A, '$other'),
      shellOf(ROOM_B, '$shared'),
    ]);

    leave();
    const afterRelease = ['needsYou', '$other', '$shared', 'done', '$shared'];
    expect(bandAndCardOrder(container)).toEqual(afterRelease);
    hover();
    act(() => settlePendingThreadTags(roomB, '$shared', { tags: { resolved } }));
    // A late local change from an old Room with the exact same IDs is not ours.
    const outgoing = new Room(ROOM_B, mx, ME);
    act(() => setPendingThreadTag(outgoing, '$shared', 'resolved', null));
    // Another client reopens the same thread while a background reply raises A.
    rerenderProps({ sections: [{ id: 'needsYou', rootIds: [a.key, b.key, c.key] }] });
    expect(bandAndCardOrder(container)).toEqual(afterRelease);
    leave();
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_B, '$shared'),
      shellOf(ROOM_A, '$other'),
    ]);
  });

  it('moves a locally resolved card through Open to Done during the same hover', () => {
    const job = makeEntry(ROOM_A, '$job', 'Working card', NOW, { isStreaming: true });
    const other = makeEntry(ROOM_B, '$other', 'Other card', NOW - 1000);
    const { container, mx, rerenderProps, shellOf } = renderList([job, other], {
      sections: [
        { id: 'needsYou', rootIds: [other.key] },
        { id: 'working', rootIds: [job.key] },
      ],
    });
    const order = () => bandAndCardOrder(container);
    fireEvent.pointerMove(shellOf(ROOM_B, '$other'), { pointerType: 'mouse' });
    rerenderProps({ sections: [{ id: 'needsYou', rootIds: [job.key, other.key] }] });
    expect(order()).toEqual(['needsYou', '$other', 'working', '$job']);

    // Resolve renders against the last published sections before the index coalesces Done.
    const resolved = { set_by: ME, set_at: new Date(NOW).toISOString() };
    act(() => setPendingThreadTag(mx.getRoom(ROOM_A)!, job.threadRootId, 'resolved', resolved));
    expect(order()).toEqual(['needsYou', '$job', '$other', 'working']);
    rerenderProps({
      sections: [
        { id: 'needsYou', rootIds: [other.key] },
        { id: 'done', rootIds: [job.key] },
      ],
    });
    expect(container.querySelector('[data-order-held]')).not.toBeNull();
    expect(order()).toEqual(['needsYou', '$other', 'working', 'done', '$job']);
  });

  it('keeps a local pin section bypass until the coalesced move out of Done', async () => {
    const done = makeEntry(ROOM_A, '$done', 'Done card', NOW, { isResolved: true });
    const other = makeEntry(ROOM_B, '$other', 'Other card', NOW);
    const sections: CompactThreadSection[] = [
      { id: 'needsYou', rootIds: [other.key] },
      { id: 'done', rootIds: [done.key] },
    ];
    const { container, mx, roomsById, rerenderProps, shellOf } = renderList([done, other], {
      sections,
    });
    const room = roomsById.get(ROOM_A)!.room;
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomCreate,
        event_id: '$create',
        room_id: ROOM_A,
        state_key: '',
        sender: ME,
        content: { room_version: '11', creator: ME },
      }),
    ]);
    vi.spyOn(mx, 'getStateEvent').mockResolvedValue({ pinned: [] });
    vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$pins' });
    const pointer = { pointerType: 'mouse' };
    const hover = () => fireEvent.pointerMove(shellOf(ROOM_B, '$other'), pointer);
    const leave = () => fireEvent.pointerLeave(shellOf(ROOM_B, '$other'), pointer);
    hover();
    let pin!: Promise<void>;
    act(() => {
      pin = setRoomEventPinned(mx, room, done.threadRootId, true);
    });

    rerenderProps({ pinnedKeys: [done.key] });
    const before = ['needsYou', '$other', 'done', '$done'];
    expect(bandAndCardOrder(container)).toEqual(before);
    rerenderProps({
      pinnedKeys: [done.key],
      sections: [{ id: 'needsYou', rootIds: [done.key, other.key] }],
    });
    const after = ['needsYou', '$done', '$other', 'done'];
    expect(bandAndCardOrder(container)).toEqual(after);

    // Finishing the same pin write must not rearm the bypass for a background unpin.
    leave();
    hover();
    await act(async () => pin);
    rerenderProps({ pinnedKeys: [], sections });
    expect(bandAndCardOrder(container)).toEqual(['needsYou', '$done', '$other']);
    leave();
    expect(bandAndCardOrder(container)).toEqual(before);
  });

  it.each([false, true])('uses distinct keys for shared roots (columns: %s)', (columns) => {
    const first = makeEntry(ROOM_A, '$shared', 'First card', NOW);
    const second = makeEntry(ROOM_B, '$shared', 'Second card', NOW - 1000);
    const { shellOf } = renderList([first, second], {
      columns,
      sections: [{ id: 'needsYou', rootIds: [first.key, second.key] }],
    });
    const shells = [shellOf(ROOM_A, '$shared'), shellOf(ROOM_B, '$shared')];
    expect(
      shells.map((shell) =>
        shell.querySelector('[data-motion-row]')?.getAttribute('data-motion-row')
      )
    ).toEqual([first.key, second.key]);
    const [a, b] = shells.map((shell) =>
      shell.querySelector<HTMLButtonElement>('[data-thread-root-id]')!
    );
    act(() => b!.focus());
    fireEvent.keyDown(b!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(a);
    act(() => b!.focus());
    stubVisibleCompactCard(b!);
    if (columns) {
      const board = b!.closest('[data-compact-columns-board]')!;
      const rect = vi.spyOn(board, 'getBoundingClientRect');
      rect.mockReturnValue(new DOMRect(300, 0, 300, 300));
      expect(runShortcut('previousThread', new KeyboardEvent('keydown'))).toBe(false);
      expect(document.activeElement).toBe(b);
      rect.mockReturnValue(new DOMRect(0, 0, 300, 300));
    }
    expect(runShortcut('previousThread', new KeyboardEvent('keydown'))).toBe(true);
    expect(document.activeElement).toBe(a);
  });

  it('advances only when the focused primary card can be resolved', async () => {
    const a = makeEntry(ROOM_A, '$shared', 'First card', NOW, { replyCount: 0 });
    const b = makeEntry(ROOM_B, '$shared', 'Second card', NOW - 1000, { replyCount: 0 });
    const view = renderList([a, b], { appWide: true, checkpointRestored: true });
    const loadRoot = (room: Room) =>
      room.getUnfilteredTimelineSet().addLiveEvent(
        new MatrixEvent({
          type: EventType.RoomMessage,
          event_id: '$shared',
          room_id: room.roomId,
          sender: ME,
          origin_server_ts: NOW,
          content: { msgtype: 'm.text', body: 'Standalone thread root' },
        }),
        { addToState: false }
      );
    const roomA = view.roomsById.get(ROOM_A)!.room;
    loadRoot(roomA);
    roomA.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomPowerLevels,
        state_key: '',
        room_id: ROOM_A,
        content: { state_default: 50, users_default: 0 },
      }),
    ]);
    const roomB = view.roomsById.get(ROOM_B)!.room;
    roomB.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomCreate,
        state_key: '',
        sender: ME,
        room_id: ROOM_B,
        content: { room_version: '11', creator: ME },
      }),
    ]);
    view.rerenderProps({ metaVersion: 2 });
    const send = vi.spyOn(view.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$resolved' });
    const resolve = () => runShortcut('resolveThread', new KeyboardEvent('keydown'));
    const buttonOf = (roomId: string) =>
      view.shellOf(roomId, '$shared').querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
    stubVisibleCompactCard(buttonOf(ROOM_A));
    stubVisibleCompactCard(buttonOf(ROOM_B));
    buttonOf(ROOM_A).focus();
    expect(resolve()).toBe(true); // The root is loaded, but the user has no permission in A.
    expect(document.activeElement).toBe(buttonOf(ROOM_A));
    const shell = view.shellOf(ROOM_B, '$shared');
    const menuButton = shell.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    stubVisibleCompactCard(menuButton);
    menuButton.focus();
    expect(resolve()).toBe(false);
    buttonOf(ROOM_B).focus();
    shell.setAttribute('inert', '');
    expect(resolve()).toBe(false);
    shell.removeAttribute('inert');

    // B has permission but the checkpoint card's root isn't in its SDK room yet.
    expect(roomB.findEventById('$shared')).toBeUndefined();
    await act(async () => {
      expect(resolve()).toBe(true);
    });
    expect(document.activeElement).toBe(buttonOf(ROOM_B));
    expect(send).not.toHaveBeenCalled();

    act(() => loadRoot(roomB));
    await act(async () => {
      expect(resolve()).toBe(true);
      expect(document.activeElement).toBe(buttonOf(ROOM_A));
      buttonOf(ROOM_B).focus();
      expect(resolve()).toBe(true);
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      ROOM_B,
      MINDROOM_THREAD_TAGS_EVENT,
      expect.objectContaining({ set_by: ME }),
      JSON.stringify(['$shared', 'resolved'])
    );
  });

  it.each([false, true])(
    'waits for the cached card root before resolving (done: %s)',
    async (done) => {
      const entry = makeEntry(ROOM_B, '$cached', 'Cached thread', NOW, {
        isResolved: done,
        replyCount: 0,
      });
      const { mx, shellOf } = renderList([entry], { appWide: true, checkpointRestored: true });
      const room = mx.getRoom(ROOM_B)!;
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: EventType.RoomCreate,
          state_key: '',
          sender: ME,
          room_id: ROOM_B,
          content: { room_version: '11', creator: ME },
        }),
      ]);
      const send = vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
      const shell = shellOf(ROOM_B, '$cached');
      const quickResolve = () =>
        shell.querySelector<HTMLButtonElement>('[data-compact-thread-resolve]');
      const track = shell.querySelector('[data-compact-card-swipe="track"]')!;
      vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 100));
      const pointer = (type: string, clientX: number) =>
        fireEvent(
          track,
          Object.assign(new MouseEvent(type, { bubbles: true, clientX }), {
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
          })
        );
      const revealTray = () => {
        fireEvent.touchStart(track, { touches: [{ clientX: 400, clientY: 0, identifier: 1 }] });
        pointer('pointerdown', 400);
        pointer('pointermove', 380);
        pointer('pointermove', 320);
        expect(shell.querySelector('[data-compact-card-swipe-action="ignore"]')).not.toBeNull();
        return shell.querySelector('[data-compact-card-swipe-action="resolve"]');
      };

      expect(room.findEventById('$cached')).toBeUndefined();
      expect.soft(quickResolve()).toBeNull();
      expect.soft(revealTray()).toBeNull();
      pointer('pointercancel', 320);

      const root = new MatrixEvent({
        type: EventType.RoomMessage,
        event_id: '$cached',
        room_id: ROOM_B,
        sender: ME,
        origin_server_ts: NOW,
        content: { msgtype: 'm.text', body: 'Cached thread' },
      });
      if (done) {
        room.createThread('$cached', undefined, [], false, true);
        const unrelated = room.createThread('$other', undefined, [], false, true);
        const readVersion = getThreadSignalChangeReader(mx);
        const version = readVersion(ROOM_B);
        const find = vi.spyOn(room, 'findEventById');
        // The first SDK Thread.Update for a different root should touch neither
        // this card nor the workflow/checkpoint reader.
        act(() =>
          unrelated.adoptCachedRoot(new MatrixEvent({ ...root.event, event_id: '$other' }))
        );
        expect(find).not.toHaveBeenCalledWith('$cached');
        expect(readVersion(ROOM_B)).toBe(version);
        act(() => adoptCachedThreadRoot(room, root));
        expect(room.getKnownEvent('$cached')).toBeUndefined();
        expect(readVersion(ROOM_B)).toBe(version);
      } else {
        act(() => {
          room.addKnownEvent(root);
        });
        expect(quickResolve()?.disabled).toBe(false);
        expect(revealTray()?.textContent).toBe('Resolve');
        pointer('pointercancel', 320);
        act(() => {
          room.forgetKnownEvent('$cached');
        });
        expect(quickResolve()).toBeNull();
        expect(revealTray()).toBeNull();
        pointer('pointercancel', 320);
        act(() => room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false }));
      }
      const trayResolve = revealTray();
      expect(trayResolve?.textContent).toBe(done ? 'Reopen thread' : 'Resolve');
      if (done) {
        await act(async () => {
          pointer('pointermove', 120);
          pointer('pointerup', 120);
        });
      } else {
        pointer('pointercancel', 320);
        const quick = quickResolve();
        expect(quick?.disabled).toBe(false);
        await act(async () => {
          fireEvent.click(quick!);
        });
      }
      expect(send).toHaveBeenCalledExactlyOnceWith(
        ROOM_B,
        MINDROOM_THREAD_TAGS_EVENT,
        done ? {} : expect.objectContaining({ set_by: ME }),
        JSON.stringify(['$cached', 'resolved'])
      );
    }
  );

  it('bands List only when timeBands is enabled and never reorders pinned cards', () => {
    const today = makeEntry(ROOM_B, '$today', 'Today thread', NOW);
    const pinnedWeek = makeEntry(ROOM_A, '$pinned', 'Pinned week thread', NOW - 2 * DAY_MS);
    const older = makeEntry(ROOM_B, '$older', 'Older thread', NOW - 8 * DAY_MS);
    const { container, rerenderProps } = renderList([today, pinnedWeek, older], {
      pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pinned')],
      timeBands: true,
    });

    expect(bandAndCardOrder(container)).toEqual([
      'today',
      '$today',
      'thisWeek',
      '$pinned',
      'older',
      '$older',
    ]);
    expect(container.querySelector('[data-pinned-threads]')).toBeNull();

    rerenderProps({
      pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pinned')],
      timeBands: false,
    });
    expect(bandAndCardOrder(container)).toEqual(['$today', '$pinned', '$older']);
  });

  it.each([false, true])(
    'bands Open after leading pins in Group and Columns (columns: %s)',
    (columns) => {
      const pinned = makeEntry(ROOM_A, '$pin', 'Pinned card', NOW - 10 * DAY_MS);
      const today = makeEntry(ROOM_B, '$today', 'Today card', NOW);
      const week = makeEntry(ROOM_A, '$week', 'Week card', NOW - 2 * DAY_MS);
      const older = makeEntry(ROOM_B, '$older', 'Older card', NOW - 8 * DAY_MS);
      const entries = [pinned, today, week, older];
      const sections: CompactThreadSection[] = [
        { id: 'needsYou', rootIds: entries.map((item) => item.key) },
      ];
      const needsYouActivityTs = new Map(entries.map((item) => [item.key, item.lastActivityTs]));

      const { container, rerenderProps } = renderList(entries, {
        columns,
        sections,
        needsYouActivityTs,
        pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pin')],
      });

      const expected = columns
        ? ['$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older']
        : ['needsYou', '$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older'];
      expect(bandAndCardOrder(container)).toEqual(expected);

      rerenderProps({
        columns,
        sections,
        needsYouActivityTs,
        pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pin')],
        sectionControls: stubSectionControls(['needsYou']),
      });
      expect(container.querySelectorAll('[data-time-band]')).toHaveLength(0);
    }
  );

  it.each([false, true])(
    'shows the restore notice only once the displayed cards are folded (columns: %s)',
    (columns) => {
      const entry = makeEntry(ROOM_A, '$held', 'Held thread', NOW);
      const sections: CompactThreadSection[] = [{ id: 'done', rootIds: [entry.key] }];
      const { rerenderProps } = renderList([entry], {
        columns,
        sections: [{ id: 'needsYou', rootIds: [entry.key] }],
        sectionControls: stubSectionControls(['done']),
        ...pendingRestore,
      });
      const pointer = { pointerType: 'mouse' };
      fireEvent.pointerMove(screen.getByText('Held thread'), pointer);
      rerenderProps({ sections });
      expect(screen.getByText('Held thread')).toBeTruthy();
      expect(screen.queryByText('Loading threads...')).toBeNull();

      fireEvent.pointerLeave(screen.getByText('Held thread'), pointer);
      expect(screen.queryByText('Held thread')).toBeNull();
      expect(screen.getByText('Loading threads...')).toBeTruthy();

      rerenderProps({ sections, ...settledRestore });
      expect(screen.queryByText('Loading threads...')).toBeNull();
    }
  );

  it.each([false, true])(
    'forces Done open without a toggle button when expandDone is true (columns: %s)',
    (columns) => {
      const done = makeEntry(ROOM_A, '$done', 'Done thread', NOW, { isResolved: true });
      const sections: CompactThreadSection[] = [{ id: 'done', rootIds: [done.key] }];
      const sectionControls = stubSectionControls(['done']);
      const { container, rerenderProps } = renderList([done], {
        columns,
        sections,
        sectionControls,
      });

      expect(screen.queryByText('Done thread')).toBeNull();

      rerenderProps({ columns, sections, sectionControls, expandDone: true });
      expect(screen.getByText('Done thread')).toBeTruthy();
      expect(
        container.querySelector(
          '[data-compact-section="done"] button, button[data-compact-column-header="done"]'
        )
      ).toBeNull();

      rerenderProps({ columns, sections, sectionControls, expandDone: false });
      expect(screen.queryByText('Done thread')).toBeNull();
    }
  );

  it.each([false, true])(
    'animates workflow bucket counts in headers and columns once settled (columns: %s)',
    (columns) => {
      const first = makeEntry(ROOM_A, '$first', 'First card', NOW);
      const second = makeEntry(ROOM_B, '$second', 'Second card', NOW - 1000);
      const { container, rerenderProps } = renderList([first], {
        columns,
        sections: [{ id: 'needsYou', rootIds: [first.key] }],
        isSettled: true,
        filterScopeKey: 'scope-a',
      });

      expect(container.querySelector('[data-workflow-count="needsYou"]')).not.toBeNull();
      expect(container.querySelector('[data-workflow-ping]')).toBeNull();

      rerenderProps({
        columns,
        entryKeys: [first.key, second.key],
        entryByKey: new Map([
          [first.key, first],
          [second.key, second],
        ]),
        sections: [{ id: 'needsYou', rootIds: [first.key, second.key] }],
        isSettled: true,
        needsYouActivityTs: new Map([
          [first.key, first.lastActivityTs],
          [second.key, second.lastActivityTs],
        ]),
        filterScopeKey: 'scope-a',
      });

      expect(
        container.querySelector('[data-workflow-count="needsYou"][data-roll="up"]')
      ).not.toBeNull();
      expect(container.querySelector('[data-workflow-ping="true"]')).not.toBeNull();
    }
  );
});
