// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ComponentProps } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { PHONE_STAGE } from '../../navigation/phonePageSlide';
import { trackpadSwipeClaimers } from '../../navigation/trackpadSwipeClaim';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { getSpaceThreadsPath } from '../../routes/pathUtils';
import { withRoomThreadExitTargetState } from '../../routes/roomNavigateState';
import { AllThreadsStage } from '../../shell/AllThreadsStage';
import { runShortcut } from '../../shortcuts/useShortcut';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView } from '../overview/CompactRoomView';
import { stubColumnLayout, stubCompactLayout } from '../overview/compactBlocks.test.shared';
import {
  COMPACT_THREAD_SECTION_ORDER,
  type CompactThreadSectionId,
} from '../overview/compactThreadSections';
import { prepareResolveReturn, useResolveReturnVisit } from '../overview/resolveReturnVisit';
import { MOUSE_REST_HOLD_MS } from '../overview/useCompactScrollFallback';
import { deferred } from '../open/test-utils/deferred';
import {
  resetPendingThreadTagsForTests,
  usePendingThreadTagsVersion,
} from '../tags/threadTagPending';
import { hasEffectiveResolvedTag, setThreadResolved } from '../tags/useMutateThreadTags';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import type { AllThreadsListProps } from './AllThreadsList';
import {
  ALL_THREADS_TEST_USER_ID as ME,
  makeSpaceThreadEntry,
  SPACE_THREADS_TEST_NOW as NOW,
} from './allThreads.test.shared';
import { AllThreadsListWithReturn, renderAllThreadsList } from './test-utils/renderAllThreadsList';

vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealFocusTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealFocusTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const ROOM = '!room:example.org';
const DEPARTURE = '[data-resolve-return-departure]';
const PLAYING = '[data-resolve-return-playing]';

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(
  layout: 'all' | 'compact' | 'space' | 'group' | 'columns' = 'all',
  {
    rootIds = ['$a', '$b', '$c'],
    buckets,
    phone = false,
    foldedDone = false,
  }: {
    rootIds?: string[];
    buckets?: Record<string, CompactThreadSectionId>;
    phone?: boolean;
    foldedDone?: boolean;
  } = {}
) {
  const grouped = layout === 'group' || layout === 'columns';
  if (layout === 'columns') onTestFinished(stubColumnLayout());
  const motion = standInForListMotion();
  const rect = motion.rects.getMockImplementation()!;
  const viewSelector = '[data-compact-room-view], [data-space-threads-list]';
  motion.rects.mockImplementation(function (this: HTMLElement) {
    if (
      this.matches(`${viewSelector}, [data-compact-room-list], [data-compact-columns-board]`) ||
      [...this.children].some((child) => child.matches(viewSelector))
    )
      return new DOMRect(0, 0, buckets ? 1360 : 680, 600);
    const column = this.closest<HTMLElement>('[data-compact-column]');
    if (!column) return rect.call(this);
    const x = Array.from(column.parentElement!.children).indexOf(column) * 340;
    if (this === column || this.hasAttribute('data-compact-column-body'))
      return new DOMRect(x, 0, 320, 600);
    const row = this.closest('[data-motion-row]');
    if (row) {
      const index = [...column.querySelectorAll('[data-motion-row]')].indexOf(row);
      return new DOMRect(x, 50 + index * 100, 320, 100);
    }
    return rect.call(this);
  });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const room = new Room(ROOM, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomCreate,
      state_key: '',
      sender: ME,
      room_id: ROOM,
      content: { room_version: '11', creator: ME },
    }),
  ]);
  const entries = rootIds.map((rootId) => {
    room.getUnfilteredTimelineSet().addLiveEvent(
      new MatrixEvent({
        type: EventType.RoomMessage,
        event_id: rootId,
        room_id: ROOM,
        sender: ME,
        origin_server_ts: NOW,
        content: { msgtype: 'm.text', body: `Thread ${rootId}` },
      }),
      { addToState: false }
    );
    return makeSpaceThreadEntry({ roomId: ROOM, threadRootId: rootId });
  });
  const projection = (retain = grouped) => {
    const projected = entries.map((entry) =>
      makeSpaceThreadEntry({
        ...entry,
        isResolved:
          buckets?.[entry.threadRootId] === 'done' ||
          hasEffectiveResolvedTag(room, entry.threadRootId),
      })
    );
    const open = projected.filter(({ isResolved }) => !isResolved);
    return {
      openIds: (retain ? projected : open).map(({ threadRootId }) => threadRootId),
      records: new Map(
        projected.map(({ threadRootId, threadRecord }) => [threadRootId, threadRecord])
      ),
      entryByKey: new Map(projected.map((entry) => [entry.key, entry])),
      entryKeys: (retain ? projected : open).map(({ key }) => key),
      beforeResolve: phone
        ? filterAndSortMultiRoomThreads({
            entries: projected,
            roomsById: new Map([[ROOM, { name: 'Room' }]]),
            allowedRoomIds: new Set([ROOM]),
            filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
            snoozeNow: NOW,
            hasMindroomAgents: true,
            beforeResolveKey: projected.find(({ threadRootId }) => threadRootId === '$b')?.key,
          }).beforeResolve
        : undefined,
      sections: grouped
        ? COMPACT_THREAD_SECTION_ORDER.flatMap((id) => {
            const members = projected
              .filter(
                ({ threadRootId, isResolved }) =>
                  id === (isResolved ? 'done' : (buckets?.[threadRootId] ?? 'working'))
              )
              .map(({ key }) => key);
            return members.length || (buckets && id === 'needsYou')
              ? [{ id, rootIds: members }]
              : [];
          })
        : undefined,
    };
  };
  function PhoneOverview(props: AllThreadsListProps) {
    useResolveReturnVisit(undefined);
    const location = useLocation();
    const navigate = useNavigate();
    const root = new URLSearchParams(location.search).get('threadId');
    return (
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <div {...{ [PHONE_STAGE]: '' }}>
          <AllThreadsStage
            waitingForAlias={false}
            page={
              root && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      void setThreadResolved(mx, room, root, true, undefined, (stillResolved) =>
                        prepareResolveReturn(location, room, root, true, stillResolved)
                      );
                    }}
                  >
                    Resolve in thread
                  </button>
                  <button type="button" onClick={() => void navigate(-1)}>
                    Back
                  </button>
                </>
              )
            }
            threads={
              <AllThreadsListWithReturn
                {...props}
                onOpenThread={(roomId, threadId) => {
                  void navigate(`/home/${roomId}/?threadId=${threadId}`, {
                    state: withRoomThreadExitTargetState(undefined, {
                      roomId,
                      threadId,
                      exitPath: '/threads/',
                      returnToOrigin: true,
                    }),
                  });
                }}
              />
            }
          />
        </div>
      </ScreenSizeProvider>
    );
  }
  const onOpenThread = vi.fn();
  const page = (() => {
    if (layout !== 'compact') {
      const list = renderAllThreadsList({
        mx,
        rooms: [room],
        entries,
        initialPath: layout === 'all' ? '/threads/' : getSpaceThreadsPath('!space:example.org'),
        ...(phone && { route: PhoneOverview }),
        props: {
          ...projection(),
          appWide: layout === 'all',
          columns: layout === 'columns',
          foldedSections: foldedDone ? ['done'] : [],
          onOpenThread,
        },
      });
      return { ...list, project: (retain?: boolean) => list.rerenderProps(projection(retain)) };
    }
    const memory = { current: new Map() };
    function Compact({ retain }: { retain: boolean }) {
      usePendingThreadTagsVersion(room);
      const { records, openIds } = projection(retain);
      return (
        <CompactRoomView
          animateResolveDeparture
          room={room}
          threadRootIds={openIds}
          threadRecordMap={records}
          compactRoomScrollStateRef={memory}
          onThreadClick={onOpenThread}
        />
      );
    }
    const compact = (retain = false) => (
      <MemoryRouter>
        <MatrixClientProvider value={mx}>
          <Compact retain={retain} />
        </MatrixClientProvider>
      </MemoryRouter>
    );
    const list = render(compact());
    return { ...list, project: (retain?: boolean) => list.rerender(compact(retain)) };
  })();
  const row = (rootId: string) =>
    page.container.querySelector<HTMLElement>(`[data-scroll-anchor="${rootId}"]`)!;
  const card = (rootId: string) =>
    row(rootId).querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
  const departure = () => page.container.querySelector<HTMLElement>(DEPARTURE);
  const playing = () => page.container.querySelector<HTMLElement>(PLAYING);
  return { ...page, motion, mx, card, row, departure, playing, onOpenThread };
}

it('folds only the latest departing shortcut card, without taking focus or waiting to write', async () => {
  const page = setup();
  const send = vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const resolve = () => {
    act(() => {
      expect(runShortcut('resolveThread', new KeyboardEvent('keydown'))).toBe(true);
    });
    page.project();
  };
  page.card('$a').focus();
  resolve();
  expect(send).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(page.card('$b'));
  await waitFor(() => expect(page.playing()?.textContent).toContain('Summary $a'));
  resolve();
  expect(send).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(page.card('$c'));
  await waitFor(() => expect(page.playing()?.textContent).toContain('Summary $b'));
  expect(page.motion.left()).toEqual([page.playing()]);
  expect(page.container.querySelectorAll(DEPARTURE)).toHaveLength(1);
  expect(page.onOpenThread).not.toHaveBeenCalled();
});

it('folds the thread resolved before phone Back, not the direct resolve before opening it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
  }));
  stubCompactLayout({ viewAttr: 'data-space-threads-list', clientHeight: 600 });
  const page = setup('all', { phone: true });
  const send = vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  page.card('$a').focus();
  await act(async () => {
    expect(runShortcut('resolveThread', new KeyboardEvent('keydown'))).toBe(true);
  });
  page.project();
  expect(page.playing()?.textContent).toContain('Summary $a');

  const neighbor = page.card('$b');
  expect(document.activeElement).toBe(neighbor);
  fireEvent.click(neighbor, { detail: 0 }); // Enter's native click.
  expect(page.card('$b')).toBe(neighbor); // Activity keeps the list mounted.
  expect(neighbor.closest('[style*="display: none"]')).not.toBeNull();
  expect(page.departure()).toBeNull();
  await act(async () => fireEvent.click(page.getByRole('button', { name: 'Resolve in thread' })));
  expect(send).toHaveBeenCalledTimes(2);
  page.project();
  fireEvent.click(page.getByRole('button', { name: 'Back' }));
  expect(page.playing()?.textContent).toContain('Summary $b');
});

it.each(['bottom clamp', 'anchor correction'])(
  'keeps the fold when the delayed Space projection causes %s',
  async (adjustment) => {
    const clamp = adjustment === 'bottom clamp';
    const page = setup('space', {
      rootIds: clamp ? ['$a', '$b', '$c'] : ['$a', '$b', '$c', '$d', '$e'],
    });
    const target = clamp ? '$c' : '$b';
    const result = deferred<{ event_id: string }>();
    const send = vi.spyOn(page.mx, 'sendStateEvent').mockReturnValue(result.promise);
    const view = page.container.querySelector<HTMLElement>('[data-space-threads-list]')!;
    const start = clamp ? 200 : 150;
    let requestedTop = start;
    vi.spyOn(view, 'clientHeight', 'get').mockReturnValue(100);
    vi.spyOn(view, 'scrollHeight', 'get').mockImplementation(
      () => Number(view.dataset.compactCardCount) * 100
    );
    vi.spyOn(view, 'scrollTop', 'get').mockImplementation(() =>
      Math.min(requestedTop, view.scrollHeight - view.clientHeight)
    );
    vi.spyOn(view, 'scrollTop', 'set').mockImplementation((top) => {
      requestedTop = top;
    });
    const rect = page.motion.rects.getMockImplementation()!;
    page.motion.rects.mockImplementation(function (this: HTMLElement) {
      const box = rect.call(this);
      if (this === view) return new DOMRect(0, 0, box.width, view.clientHeight);
      return this.closest('[data-motion-row], [data-scroll-anchor]')
        ? new DOMRect(box.x, box.y - view.scrollTop, box.width, box.height)
        : box;
    });
    fireEvent.scroll(view);

    fireEvent.click(page.row(target).querySelector('[data-compact-thread-resolve]')!);
    expect(send).toHaveBeenCalledTimes(1);
    expect(view.scrollTop).toBe(start);
    expect(page.departure()).toBeNull();

    page.project();
    expect(view.scrollTop).toBe(start - 100);
    if (!clamp) expect(view.scrollHeight - view.clientHeight).toBeGreaterThan(start);
    const held = page.departure();
    expect(held?.textContent).toContain(`Summary ${target}`);
    fireEvent.scroll(view); // The browser delivers the notification after the list commit.
    expect(page.departure()).toBe(held);
    await act(async () => result.resolve({ event_id: '$saved' }));
    await waitFor(() => expect(page.playing()).toBe(held));

    view.scrollTop = 25;
    fireEvent.scroll(view);
    expect(page.departure()).toBeNull();
  }
);

it('writes from the Compact quick action, but only acknowledges a successful departure', async () => {
  const page = setup('compact');
  const result = deferred<{ event_id: string }>();
  const send = vi
    .spyOn(page.mx, 'sendStateEvent')
    .mockReturnValueOnce(result.promise)
    .mockResolvedValue({ event_id: '$saved' });
  const quick = (rootId: string) =>
    page.row(rootId).querySelector('[data-compact-thread-resolve]')!;
  fireEvent.click(quick('$a'));
  expect(send).toHaveBeenCalledTimes(1);
  expect(page.departure()).not.toBeNull();
  expect(page.playing()).toBeNull();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await act(async () => result.reject(new Error('offline')));
  expect(error).toHaveBeenCalledWith('[CompactRoomView] Resolve failed:', expect.any(Error));
  expect(page.departure()).toBeNull();
  expect(page.card('$a')).toBeTruthy();

  page.project(true); // This filter keeps the resolved row in its original slot.
  await act(async () => fireEvent.click(quick('$a')));
  expect(page.departure()).toBeNull();
  page.project();
  await act(async () => fireEvent.click(quick('$b')));
  await waitFor(() => expect(page.playing()?.textContent).toContain('$b'));
  expect(page.onOpenThread).not.toHaveBeenCalled();
});

it('folds from the Grouped card menu into expanded Done without waiting for dismissal', async () => {
  const page = setup('group');
  const send = vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  fireEvent.contextMenu(page.card('$a'));
  const resolve = await waitFor(() => {
    const item = document.querySelector<HTMLElement>('[data-thread-action="resolve"]');
    expect(item).not.toBeNull();
    return item!;
  });
  await act(async () => fireEvent.click(resolve));
  expect(send).toHaveBeenCalledTimes(1);
  page.project();
  await waitFor(() => expect(page.playing()?.textContent).toContain('Summary $a'));
  expect(page.row('$a').previousElementSibling?.getAttribute('data-compact-section')).toBe('done');
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(page.onOpenThread).not.toHaveBeenCalled();
});

it.each(['Shift+F10', 'More + Enter'] as const)(
  'returns from the Resolve menu opened with %s to the next Working card',
  async (opener) => {
    const page = setup('group', { foldedDone: true });
    vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
    const trigger =
      opener === 'Shift+F10'
        ? page.card('$b')
        : page.row('$b').querySelector<HTMLElement>('[data-compact-thread-more]')!;
    act(() => trigger.focus());
    if (opener === 'Shift+F10') fireEvent.keyDown(trigger, { key: 'F10', shiftKey: true });
    else fireEvent.click(trigger, { detail: 0 }); // The click dispatched by keyboard activation.
    const resolve = await page.findByRole('menuitem', { name: 'Resolve', exact: true });
    act(() => resolve.focus());
    await act(async () => fireEvent.click(resolve));
    page.project();

    // The cue starts while the menu is still open; Escape cannot restore its removed trigger.
    await waitFor(() => expect(page.playing()?.textContent).toContain('Summary $b'));
    expect(trigger.isConnected).toBe(false);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(page.card('$c')));
    expect(page.queryByRole('menu')).toBeNull();
  }
);

it.each([
  ['group', false],
  ['group', true],
  ['columns', false],
  ['columns', true],
] as const)(
  'settles the last Working card after a mouse click in %s (moves: %s)',
  async (layout, moves) => {
    vi.useFakeTimers();
    const page = setup(layout, { buckets: { $b: moves ? 'later' : 'done', $c: 'done' } });
    const section = (id: string) =>
      page.container.querySelector<HTMLElement>(
        layout === 'columns' ? `[data-compact-column="${id}"]` : `[data-compact-section="${id}"]`
      );
    const quick = page.row('$a').querySelector('[data-compact-thread-resolve]')!;
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
    fireEvent.pointerMove(quick, pointer);
    fireEvent.pointerDown(quick, pointer);
    fireEvent.pointerUp(quick, pointer);
    await act(async () => fireEvent.click(quick));
    expect(section('working')).not.toBeNull();

    page.project();
    await act(() => vi.advanceTimersByTimeAsync(32));
    const playing = page.playing();
    if (moves) expect(playing?.textContent).toContain('Summary $a');
    else expect(page.departure()).toBeNull();
    expect(section('working')).toBeNull();
    expect(section('needsYou')).not.toBeNull();
    const later = section('later');
    if (moves) expect(later?.style.transition).toContain('710ms');

    await act(() => vi.advanceTimersByTimeAsync(MOUSE_REST_HOLD_MS));
    expect(section('working')).toBeNull();
    expect(section('later')).toBe(later);
    if (moves) expect(later?.style.transition).toContain('710ms');
    expect(page.playing()).toBe(playing);
  }
);

it.each([
  ['compact', 'touch'],
  ['columns', 'touch'],
  ['columns', 'trackpad'],
  ['columns', 'parked tray'],
] as const)('folds a %s card at rest after Resolve by %s', async (layout, via) => {
  const page = setup(layout);
  const send = vi.spyOn(page.mx, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const result = deferred<{ event_id: string }>();
  const track = page.row('$a').querySelector<HTMLElement>('[data-compact-card-swipe="track"]')!;
  if (via === 'touch') {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    send.mockReturnValue(result.promise);
    const pointer = (type: string, clientX: number) =>
      fireEvent(
        track,
        Object.assign(new MouseEvent(type, { bubbles: true, clientX }), {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
        })
      );
    fireEvent.touchStart(track, { touches: [{ clientX: 400, clientY: 0, identifier: 1 }] });
    pointer('pointerdown', 400);
    pointer('pointermove', 370);
    pointer('pointermove', 100);
    await act(async () => pointer('pointerup', 100));
  } else {
    const path: Element[] = [];
    for (let el: HTMLElement | null = track; el; el = el.parentElement) path.push(el);
    act(() => {
      const claim = [...trackpadSwipeClaimers]
        .map((claimer) =>
          claimer.claim({
            path,
            deltaX: via === 'trackpad' ? 300 : 90,
            deltaY: 0,
            rtl: false,
            blockedByDom: false,
          })
        )
        .find(Boolean);
      expect(claim).toBeDefined();
      claim!.end();
    });
    if (via === 'parked tray') {
      const button = page
        .row('$a')
        .querySelector('[data-parked] [data-compact-card-swipe-action="resolve"]')!;
      await act(async () => fireEvent.click(button));
    }
  }
  expect(send).toHaveBeenCalledTimes(1);
  page.project();
  if (via === 'touch') {
    // The optimistic projection must hold the departing slot even before the release timer.
    expect(page.container.querySelector('[data-order-held]')).not.toBeNull();
    expect(page.departure()?.textContent).toContain('$a');
    if (layout === 'compact') {
      const neighbor = page.row('$b').querySelector<HTMLElement>('[data-motion-row]');
      expect(neighbor?.style.translate).toBe('0px 100px');
    }
    await act(() => vi.advanceTimersByTimeAsync(0));
    vi.useRealTimers();
    await act(async () => result.resolve({ event_id: '$saved' }));
  }
  await waitFor(() => expect(page.playing()?.textContent).toContain('$a'));
  expect(page.playing()?.querySelector('[data-compact-card-swipe="action"]')).toBeNull();
  expect(
    page.playing()?.querySelector<HTMLElement>('[data-compact-card-swipe="track"]')?.style.transform
  ).toBe('');
  if (layout === 'columns')
    expect(page.card('$a').closest('[data-compact-column="done"]')).not.toBeNull();
  expect(page.onOpenThread).not.toHaveBeenCalled();
});
