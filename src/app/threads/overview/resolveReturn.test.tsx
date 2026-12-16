// @vitest-environment jsdom
import type { MatrixClient } from 'matrix-js-sdk';
import { useRef, useState, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  list,
  ROOM_ID,
  room,
  setupCompactMotion,
  state,
  stubResolveReturnLayout,
} from './CompactRoomView.motion.test.shared';
import { prepareResolveReturn, useResolveReturnVisit } from './resolveReturnVisit';
import { useThreadKeys } from '../../room/useThreadKeys';
import { runShortcut } from '../../shortcuts/useShortcut';
import { withRoomThreadExitTargetState } from '../../routes/roomNavigateState';
import { requestOverviewCardReturn, useHistoryStackRecorder } from '../../routes/historyStack';
import { RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  createLiveBackSwipeScene,
  PHONE_STAGE,
  playLiveSlide,
  skipActiveLiveSlide,
} from '../../navigation/phonePageSlide';
import { AllThreadsStage } from '../../shell/AllThreadsStage';
import { useAllThreadsUnderLayer } from '../all/allThreadsUnderLayerContext';
import { clearPendingThreadTag, setPendingThreadTag } from '../tags/threadTagPending';
import { LONGEST_PLAY_MS } from '../../ui/listMotion';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { CompactThreadLayout } from './compactRoomSections';
import { stubCompactLayout, tickFrames } from './compactBlocks.test.shared';
import { useCompactColumnsAvailable } from './useCompactColumnsAvailable';

let motion: ReturnType<typeof setupCompactMotion>;

beforeEach(() => {
  motion = setupCompactMotion();
});

afterEach(() => {
  act(() => skipActiveLiveSlide(false));
  cleanup();
  vi.unstubAllGlobals();
  motion.restore();
  vi.useRealTimers();
});

const DEPARTURE = '[data-resolve-return-departure]';
const PLAYING = '[data-resolve-return-playing]';
const ENTERING = 'data-resolve-return-entering';

type ReturnOptions = {
  layout?: CompactThreadLayout;
  undo?: boolean;
  delayed?: boolean;
  phone?: boolean;
  pinnedReply?: boolean;
  beside?: boolean;
  includeDone?: boolean;
  measureColumns?: boolean;
  changedFilter?: boolean;
  filterScopeKey?: string;
  activityOrder?: string[];
  stillResolved?: () => boolean;
  divider?: 'time band' | 'stale cleanup';
};

function ResolveControls({
  resolve,
  leave,
  showBeside,
}: {
  resolve: () => void;
  leave: () => void;
  showBeside?: () => void;
}) {
  const layers = useAllThreadsUnderLayer();
  const peek = () => layers?.enterLiveAllThreadsPeek() ?? null;
  return (
    <>
      <button type="button" onClick={resolve}>
        Resolve
      </button>
      <button
        type="button"
        onClick={() => {
          const under = peek();
          if (under) playLiveSlide({ ...under, direction: 'back', onCommit: leave });
          else leave();
        }}
      >
        Back
      </button>
      {layers && (
        <button
          type="button"
          onClick={() => {
            const scene = createLiveBackSwipeScene({ enterLiveUnder: peek, onCommit: leave });
            scene?.update(80, 0.2);
            settleSwipe = () => scene?.cleanup(false);
          }}
        >
          Peek
        </button>
      )}
      {showBeside && (
        <button type="button" onClick={showBeside}>
          Show beside
        </button>
      )}
    </>
  );
}

let settleSwipe: () => void;
let acknowledge: (written: boolean) => void;
const mx = { getSafeUserId: () => '@reader:example.org' } as MatrixClient;
const OVERVIEW = '/threads/';
const ROOM_PATH = `/home/${ROOM_ID}/`;
const activityTs = (id: string) => {
  const day = new Date();
  day.setHours(12, 0, 0, 0);
  day.setDate(day.getDate() - (id === '$c' ? 8 : id === '$b' ? 1 : 0));
  return day.getTime();
};

function MeasuredColumns({ children }: { children: (mode: boolean | null) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const available = useCompactColumnsAvailable(ref);
  return (
    <div ref={ref} data-measured-overview="">
      {children(available ?? null)}
    </div>
  );
}

function ReturningList({
  layout = 'list',
  undo,
  delayed,
  phone,
  pinnedReply,
  beside,
  includeDone,
  measureColumns,
  changedFilter,
  filterScopeKey,
  activityOrder,
  divider,
  stillResolved = () => state.resolved,
}: ReturnOptions) {
  useResolveReturnVisit(undefined);
  useHistoryStackRecorder(undefined);
  const location = useLocation();
  const navigate = useNavigate();
  const scrollMemory = useRef<ScrollAnchorMemory>(new Map());
  const areaRef = useRef<HTMLDivElement>(null);
  const [resolved, setResolved] = useState(false);
  const [besideShown, setBesideShown] = useState(false);
  const [agedOut, setAgedOut] = useState(false);
  const inThread = !!location.search;
  const origin = phone ? OVERVIEW : ROOM_PATH;
  const leave = (byKey?: true) => {
    if (byKey) requestOverviewCardReturn(room.client, origin, '$a');
    // Contextual Back skips the extra same-thread entry made by the pin.
    void navigate(pinnedReply ? -2 : -1);
  };
  useThreadKeys({
    roomId: ROOM_ID,
    areaRef,
    openThreadId: inThread ? '$a' : undefined,
    viewMode: 'compact',
    onOpenThread: vi.fn(),
    onExitThread: leave,
    onFocusComposer: vi.fn(),
    onFocusThread: vi.fn(),
  });
  const ids = [...state.working, ...(state.lastInBucket ? ['$b'] : []), ...state.done];
  const overviewList = (columnsMode: boolean | null = layout === 'columns') =>
    list(
      agedOut
        ? ['$b']
        : resolved && layout === 'list' && !includeDone
          ? ids.filter((id) => id !== '$a')
          : ids,
      false,
      (rootId) => {
        void navigate(`${ROOM_PATH}?threadId=${rootId}`, {
          state: withRoomThreadExitTargetState(undefined, {
            roomId: ROOM_ID,
            threadId: rootId,
            exitPath: origin,
            ...(phone && { returnToOrigin: true }),
          }),
        });
      },
      layout,
      scrollMemory,
      {
        columnsMode,
        expandDone: !!state.done.length,
        filterScopeKey: changedFilter && resolved ? 'last-week' : filterScopeKey,
        orderBeforeResolve: resolved && !changedFilter ? { id: '$a', itemIds: ids } : undefined,
        ...(divider && {
          listTimeBandsEnabled: true,
          threadRecordMap: new Map(
            ids.map((id) => [
              id,
              {
                status: { isResolved: resolved && id === '$a', lastActivityTs: activityTs(id) },
              } as ThreadRecord,
            ])
          ),
          staleCleanup:
            divider === 'stale cleanup'
              ? {
                  count: 1,
                  days: 7,
                  cutoffTs: activityTs('$c'),
                  eligibleIds: new Set(['$c']),
                  onOpen: vi.fn(),
                }
              : undefined,
        }),
      }
    );
  const overview = measureColumns ? (
    <MeasuredColumns>{overviewList}</MeasuredColumns>
  ) : (
    overviewList()
  );
  const controls = (
    <ResolveControls
      resolve={() => {
        acknowledge = prepareResolveReturn(location, room, '$a', true, stillResolved)!;
        state.resolved = true;
        setResolved(true);
        if (!delayed) acknowledge(true);
      }}
      leave={leave}
      showBeside={beside ? () => setBesideShown(true) : undefined}
    />
  );
  if (!phone)
    return (
      <div ref={areaRef}>
        {inThread && controls}
        {inThread && pinnedReply && (
          <button
            type="button"
            onClick={() =>
              void navigate(`${ROOM_PATH}%24reply?threadId=%24a`, {
                state: withRoomThreadExitTargetState(undefined, {
                  roomId: ROOM_ID,
                  threadId: '$a',
                  exitPath: location.pathname + location.search,
                }),
              })
            }
          >
            Pinned reply
          </button>
        )}
        {inThread && undo && (
          <button
            type="button"
            onClick={() => {
              state.resolved = false;
              setResolved(false);
            }}
          >
            Reopen
          </button>
        )}
        {inThread && activityOrder && (
          <button
            type="button"
            onClick={() => {
              state.working = activityOrder;
            }}
          >
            Receive activity
          </button>
        )}
        {(!inThread || besideShown) && overview}
        {includeDone && !inThread && (
          <button type="button" onClick={() => setAgedOut(true)}>
            Advance time filter
          </button>
        )}
      </div>
    );
  return (
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <MatrixClientProvider value={mx}>
        <div {...{ [PHONE_STAGE]: '' }}>
          <AllThreadsStage page={controls} threads={overview} waitingForAlias={false} />
        </div>
      </MatrixClientProvider>
    </ScreenSizeProvider>
  );
}

const startReturn = (options?: ReturnOptions, beforeOpen?: (host: HTMLElement) => void) => {
  stubResolveReturnLayout(motion, options?.layout === 'columns', !!options?.measureColumns);
  const page = render(
    <MemoryRouter initialEntries={[options?.phone ? OVERVIEW : ROOM_PATH]}>
      <ReturningList {...options} />
    </MemoryRouter>
  );
  beforeOpen?.(page.container);
  fireEvent.click(page.container.querySelector('[data-thread-root-id="$a"]')!);
  return page;
};

const click = (page: ReturnType<typeof render>, name: string) =>
  fireEvent.click(page.getByRole('button', { name }));
const resolveAndBack = (page: ReturnType<typeof render>) => {
  click(page, 'Resolve');
  click(page, 'Back');
};

it.each([
  ['list', 'warm', true, ['$c', '$a', '$b']],
  ['list', 'warm', false, ['$c', '$b', '$e']],
  ['list', 'new card', true, ['$new', '$c', '$a']],
  ['group', 'new card', true, ['$new', '$c', '$a']],
  ['list', 'new card', false, ['$d', '$c', '$b']],
  ['list', 'unmeasured prefix', true, ['$c', '$a', '$b']],
] as const)(
  'shows current %s order at the saved offset (%s, source visible: %s)',
  async (mode, arrival, visible, order) => {
    vi.useFakeTimers();
    // jsdom cannot interpolate CSS; the static motion alternative paints the same first frame.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    }));
    // Measure the opening list; a card that arrives during the visit has no cached height.
    const prefix = Array.from({ length: 24 }, (_, i) => `$prefix-${i}`);
    const suffix = Array.from({ length: 24 }, (_, i) => `$suffix-${i}`);
    state.working = [...prefix, '$b', '$a', '$c', '$d', '$e', ...suffix];
    const view = '[data-compact-room-view]';
    const layout = stubCompactLayout({ clientHeight: 300 });
    const rect = motion.rects.getMockImplementation()!;
    motion.rects.mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-compact-room-list')) return new DOMRect(0, 0, 300, 300);
      return rect.call(this.closest<HTMLElement>('[data-scroll-anchor]') ?? this);
    });
    const activityOrder = [
      ...prefix,
      ...(visible ? ['$d', '$c', '$a', '$b'] : ['$a', '$d', '$c', '$b']),
      '$e',
      ...suffix,
    ];
    if (arrival === 'new card') activityOrder.splice(prefix.length + 1, 0, '$new');
    if (arrival === 'unmeasured prefix')
      activityOrder.splice(0, prefix.length, ...prefix.map((id) => `${id}-new`));
    const page = render(
      <MemoryRouter initialEntries={[ROOM_PATH]}>
        <ReturningList activityOrder={activityOrder} layout={mode} />
      </MemoryRouter>
    );
    tickFrames(16);
    const viewportBefore = page.container.querySelector<HTMLElement>(view)!;
    layout.scroll(viewportBefore, 2500);
    expect(viewportBefore.querySelectorAll('[data-motion-row]').length).toBeLessThan(
      state.working.length
    );
    fireEvent.click(viewportBefore.querySelector('[data-thread-root-id="$a"]')!);
    click(page, 'Receive activity');
    resolveAndBack(page);

    const viewport = page.container.querySelector<HTMLElement>(view)!;
    // Inspect the initial return and each discovery frame, not just the eventual placement.
    for (let frame = 0; frame < 8; frame += 1) {
      if (viewport.scrollTop !== 2500) {
        expect(viewport.style.opacity).toBe('0');
        expect(viewport.querySelector('[data-motion-row]')?.closest('[inert]')).toBeTruthy();
      }
      tickFrames(1);
    }
    expect(viewport.style.opacity).not.toBe('0');
    const cue = page.container.querySelector<HTMLElement>(PLAYING);
    const painted = [...viewport.querySelectorAll<HTMLElement>('[data-motion-row]')]
      .filter((row) => row.getBoundingClientRect().height > 0)
      .map((row) => ({
        id: row.dataset.motionRow,
        top:
          row.getBoundingClientRect().top +
          (Number.parseFloat(row.style.translate.split(' ')[1] ?? '') || 0),
      }));
    if (cue)
      painted.push({
        id: cue.textContent?.includes('$a') ? '$a' : undefined,
        top: Number.parseFloat(cue.style.top),
      });
    expect(viewport.scrollTop).toBe(2500);
    expect(
      painted
        .filter(({ top }) => top >= 0 && top < 300)
        .sort((a, b) => a.top - b.top)
        .map(({ id }) => id)
    ).toEqual(order);
    expect(cue !== null).toBe(visible);
  }
);

it('folds back to the Compact room after resolving from a pinned reply', () => {
  const page = startReturn({ pinnedReply: true, delayed: true });
  click(page, 'Pinned reply');
  resolveAndBack(page);

  expect(page.container.querySelector('[data-thread-root-id="$b"]')).not.toBeNull();
  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
});

it.each(['list', 'group', 'columns'] as const)(
  'shows the card before its neighbour glides after returning to %s',
  async (layout) => {
    const page = startReturn({ layout });
    resolveAndBack(page);
    await waitFor(() => expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a'));
    const departure = page.container.querySelector(DEPARTURE);
    expect(departure?.hasAttribute('inert')).toBe(true);
    expect(departure?.getAttribute('aria-hidden')).toBe('true');
    expect(page.container.querySelector('[data-thread-root-id="$a"]')).toBeNull();
    expect(
      page.container.querySelector<HTMLElement>('[data-motion-row="$b"]')?.style.transition
    ).toContain('710ms');
    if (layout !== 'list') {
      const done =
        layout === 'columns'
          ? '[data-compact-column-rail="done"]'
          : '[data-compact-section="done"] button';
      expect(page.container.querySelector(done)?.getAttribute('aria-expanded')).toBe('false');
    }
  }
);

it.each([
  ['time band', '[data-time-band="thisWeek"]'],
  ['stale cleanup', '[data-stale-threads-divider]'],
] as const)('holds the %s divider below the departure until it can glide', (divider, selector) => {
  state.working = ['$x', '$a', '$b', '$c'];
  const page = startReturn({ delayed: true, divider });
  resolveAndBack(page);

  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
  expect(page.container.querySelector<HTMLElement>(selector)?.style.translate).toBe('0px 100px');
});

it('keeps the Columns divider in the held slot with its card', async () => {
  vi.useFakeTimers();
  state.working = ['$x', '$a', '$b'];
  state.needsYouActivityTs = new Map(state.working.map((id) => [id, activityTs(id)]));
  const page = startReturn({ layout: 'columns', delayed: true });
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(32));

  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
  const column = page.container.querySelector('[data-compact-column-body="needsYou"]');
  const card = column?.querySelector<HTMLElement>('[data-motion-row="$b"]');
  const divider = column?.querySelector<HTMLElement>('[data-time-band="thisWeek"]');
  expect(card?.style.translate).toBe('0px 100px');
  expect(divider?.style.translate).toBe('0px 100px');
});

it('holds the new header in the departing slot but reveals it on keyboard focus', () => {
  state.working = ['$b', '$a'];
  const done = '[data-compact-section="done"]';
  const page = startReturn({ layout: 'group', delayed: true }, (host) => {
    expect(host.querySelector(done)).toBeNull();
  });
  resolveAndBack(page);

  const copy = page.container.querySelector<HTMLElement>(DEPARTURE)!;
  const header = page.container.querySelector<HTMLElement>(done)!;
  const button = header.querySelector('button')!;
  expect(copy.textContent).toContain('$a');
  expect(header.getBoundingClientRect().top).toBe(Number.parseFloat(copy.style.top));
  expect(header.hasAttribute(ENTERING)).toBe(true);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(page.container.querySelector(`[${ENTERING}]`)).toBe(header);

  act(() => button.focus());
  expect(document.activeElement).toBe(button);
  expect(header.hasAttribute(ENTERING)).toBe(false);
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it.each([
  ['group', false],
  ['group', true],
  ['columns', false],
  ['columns', true],
] as const)('%s Done folds only when its slot moves (Later: %s)', async (layout, later) => {
  vi.useFakeTimers();
  Object.assign(state, { working: ['$a'], lastInBucket: later, done: ['$c'] });
  const page = startReturn({ layout, delayed: true });
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(32));
  const live = page.container.querySelector<HTMLElement>('[data-motion-row="$a"]')!;
  expect(live.style.opacity).toBe(later ? '0' : '');
  expect(live.hasAttribute(ENTERING)).toBe(later);
  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING) !== null).toBe(later);
});

it('keeps a visible neighbor under the pointer when pressing it focuses the card', () => {
  const page = startReturn({ delayed: true });
  resolveAndBack(page);
  const neighbor = page.container.querySelector<HTMLElement>('[data-thread-root-id="$b"]')!;
  const row = neighbor.closest<HTMLElement>('[data-motion-row]')!;
  expect(row.style.translate).toBe('0px 100px');
  fireEvent.mouseDown(neighbor);
  act(() => neighbor.focus()); // Chromium focuses on mouse-down, before dispatching the click.
  expect(document.activeElement).toBe(neighbor);
  expect(row.style.translate).toBe('0px 100px');
  fireEvent.mouseUp(neighbor);
  fireEvent.click(neighbor);
  expect(page.getByRole('button', { name: 'Back' })).toBeTruthy();
});

it.each(['pending', 'queued', 'gliding', 'reduced'])(
  'holds a pressed card through %s return motion',
  async (phase) => {
    vi.useFakeTimers();
    if (phase === 'reduced') {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
      }));
    }
    const page = startReturn({ delayed: phase === 'pending' });
    resolveAndBack(page);
    if (phase === 'pending') await act(() => vi.advanceTimersByTimeAsync(LONGEST_PLAY_MS - 50));
    else if (phase !== 'queued') await act(() => vi.advanceTimersByTimeAsync(740));
    const card = page.container.querySelector<HTMLElement>('[data-thread-root-id="$b"]')!;
    const row = card.closest<HTMLElement>('[data-motion-row]')!;
    const painted = phase === 'gliding' ? '0px 60px' : '0px 100px';
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    const readStyle = window.getComputedStyle.bind(window);
    // jsdom jumps CSS transitions to their destination instead of painting intermediate frames.
    const frame = document.createElement('div').style;
    frame.cssText = row.style.cssText;
    frame.translate = painted;
    const style =
      phase === 'gliding'
        ? vi
            .spyOn(window, 'getComputedStyle')
            .mockImplementation((element, pseudo) =>
              element === row ? frame : readStyle(element, pseudo)
            )
        : undefined;
    try {
      fireEvent.pointerDown(card, pointer);
    } finally {
      style?.mockRestore();
    }
    // The short pending press spans the original write deadline.
    await act(() => vi.advanceTimersByTimeAsync(phase === 'pending' ? 100 : 750));
    expect(row.style.translate).toBe(painted);
    expect(row.style.transition).toBe('none');
    if (phase === 'queued') {
      fireEvent.pointerCancel(card, pointer);
      expect(page.container.querySelector(DEPARTURE)).toBeNull();
    } else {
      fireEvent.pointerUp(card, pointer);
      const atClick = vi.fn(() => row.style.translate);
      card.addEventListener('click', atClick, { once: true });
      fireEvent.click(card);
      expect(atClick).toHaveReturnedWith(painted);
      expect(page.getByRole('button', { name: 'Back' })).toBeTruthy();
    }
    expect(row.style.translate).toBe('');
  }
);

it.each(['mounted', 'scrolled', 'folded'] as const)(
  'yields to room keyboard Back before placing a reachable Done card (%s)',
  async (mode) => {
    const doneBody = '[data-compact-column-body="done"]';
    const scrolled = mode === 'scrolled';
    const doneCount = mode === 'folded' ? 0 : scrolled ? 40 : 1;
    state.done = Array.from({ length: doneCount }, (_, i) => `$done-${i}`);
    const page = startReturn({ layout: 'columns' }, (host) => {
      if (!scrolled) return;
      const body = host.querySelector<HTMLElement>(doneBody)!;
      body.scrollTop = 1800;
      fireEvent.scroll(body);
    });
    const scroll = vi.fn(() => page.container.querySelector(DEPARTURE));
    HTMLElement.prototype.scrollIntoView = scroll;
    onTestFinished(() => void Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'));
    const scrollTo = HTMLElement.prototype.scrollTo;
    const placeWindow = vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
      y?: number
    ) {
      if (this.matches(doneBody) && typeof options === 'object' && (options.top ?? Infinity) < 100)
        scroll();
      Reflect.apply(scrollTo, this, [options, y]);
    });
    onTestFinished(() => placeWindow.mockRestore());
    click(page, 'Resolve');
    const key = new KeyboardEvent('keydown', { altKey: true });
    Object.defineProperty(key, 'target', { value: page.getByRole('button', { name: 'Back' }) });
    act(() => {
      expect(runShortcut('leaveThread', key)).toBe(true);
    });
    if (mode === 'folded') {
      await waitFor(() =>
        expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a')
      );
      expect(scroll).not.toHaveBeenCalled();
      return;
    }
    expect(scroll).toHaveBeenCalled();
    if (scrolled) fireEvent.scroll(page.container.querySelector(doneBody)!);
    expect(scroll.mock.results.every(({ value }) => value === null)).toBe(true);
    expect(document.activeElement).toBe(page.container.querySelector('[data-thread-root-id="$a"]'));
  }
);

it('holds then glides the old Done card below a newly resolved card in Columns', async () => {
  vi.useFakeTimers();
  state.done = ['$c'];
  const page = startReturn({ layout: 'columns' });
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(64));
  const done = page.container.querySelector<HTMLElement>('[data-motion-row="$c"]')!;
  expect(done.style.transition).toMatch(/translate.*710ms/);
  expect(done.style.translate).toBe('none');
});

it.each([false, true])(
  'waits for Columns to measure on remount (filter changed: %s)',
  async (changedFilter) => {
    vi.useFakeTimers();
    const board = '[data-compact-columns-board]';
    const page = startReturn({ layout: 'columns', measureColumns: true, changedFilter }, (host) => {
      expect(host.querySelector(board)).not.toBeNull();
    });
    resolveAndBack(page);
    expect(page.container.querySelector(board)).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(32));
    if (changedFilter) expect(page.container.querySelector(DEPARTURE)).toBeNull();
    else expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a');
  }
);

it('holds a static acknowledgement, then puts the live neighbor in its final slot without a transition', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
  }));
  const page = startReturn();
  resolveAndBack(page);
  const neighbor = page.container.querySelector<HTMLElement>('[data-motion-row="$b"]')!;
  const cue = page.container.querySelector(PLAYING);
  expect(cue?.textContent).toContain('$a');
  expect(neighbor.style.translate).toMatch(/^0px 100px$/);
  motion.stubStaleReducedRect(neighbor);
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(page.container.querySelector(PLAYING)).toBe(cue);
  expect(neighbor.style.translate).toMatch(/^0px 100px$/);
  expect(neighbor.style.transition).toBe('none');
  await act(() => vi.advanceTimersByTimeAsync(350));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  expect(neighbor.style.translate).toBe('');
  expect(neighbor.style.transition).toBe('');
});

it('does not replay a receipt after Undo or an ordinary Back', async () => {
  const page = startReturn({ undo: true });
  click(page, 'Resolve');
  click(page, 'Reopen');
  click(page, 'Back');
  await waitFor(() =>
    expect(page.container.querySelector('[data-motion-row="$a"]')).not.toBeNull()
  );
  await act(() => new Promise<void>((next) => requestAnimationFrame(() => next())));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  state.working = ['$b', '$a'];
  page.rerender(
    <MemoryRouter initialEntries={[ROOM_PATH]}>
      <ReturningList undo />
    </MemoryRouter>
  );
  expect(motion.glided()).toContain('$b');

  fireEvent.click(page.container.querySelector('[data-thread-root-id="$a"]')!);
  fireEvent.click(page.getByRole('button', { name: 'Back' }));
  expect(page.container.querySelector('[data-motion-row="$a"]')).not.toBeNull();
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('does not replay the departure when the filter changes during the fold', async () => {
  vi.useFakeTimers();
  const page = startReturn();
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING)).not.toBeNull();
  page.rerender(
    <MemoryRouter initialEntries={[ROOM_PATH]}>
      <ReturningList filterScopeKey="new-filter" />
    </MemoryRouter>
  );
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('drops the playing acknowledgement as soon as Undo reopens the thread', async () => {
  vi.useFakeTimers();
  const page = startReturn();
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING)).not.toBeNull();
  try {
    act(() => {
      state.resolved = false;
      setPendingThreadTag(room, '$a', RESOLVED_TAG, null);
    });
    expect(page.container.querySelector(DEPARTURE)).toBeNull();
  } finally {
    clearPendingThreadTag(room, '$a', RESOLVED_TAG);
  }
});

it.each([false, true])(
  'stops reading the resolve receipt after playback (reduced: %s)',
  async (reduced) => {
    vi.useFakeTimers();
    if (reduced) {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
      }));
    }
    const stillResolved = vi.fn(() => state.resolved);
    const page = startReturn({ stillResolved });
    resolveAndBack(page);
    await act(() => vi.advanceTimersByTimeAsync(32));
    expect(page.container.querySelector(PLAYING)).not.toBeNull();
    expect(stillResolved).toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(LONGEST_PLAY_MS));
    expect(page.container.querySelector(DEPARTURE)).toBeNull();
    stillResolved.mockClear();

    page.rerender(
      <MemoryRouter initialEntries={[ROOM_PATH]}>
        <ReturningList stillResolved={stillResolved} />
      </MemoryRouter>
    );
    expect(stillResolved).not.toHaveBeenCalled();
    try {
      act(() => setPendingThreadTag(room, '$a', RESOLVED_TAG, null));
      expect(stillResolved).not.toHaveBeenCalled();
    } finally {
      clearPendingThreadTag(room, '$a', RESOLVED_TAG);
    }
  }
);

it('uses the live source, not a snapshot, during the phone Back slide', async () => {
  vi.useFakeTimers();
  const page = startReturn({ phone: true });
  act(() => skipActiveLiveSlide()); // Finish the forward navigation before resolving.
  click(page, 'Resolve');
  click(page, 'Peek');
  const departure = () => page.container.querySelector(DEPARTURE);
  expect(page.container.querySelector('[data-resolve-return-source]')?.textContent).toContain('$a');
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(departure()).toBeNull();
  expect(page.container.querySelector(PLAYING)).toBeNull();
  act(() => settleSwipe());
  expect(departure()).toBeNull();

  click(page, 'Back');
  expect(departure()).toBeNull();
  expect(page.container.querySelector('[data-resolve-return-source]')?.textContent).toContain('$a');
  await act(async () => {
    for (const layer of page.container.querySelectorAll('[data-swiping]')) {
      fireEvent.transitionEnd(layer);
    }
  });
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.queryByRole('button', { name: 'Back' })).toBeNull();
  const returned = departure();
  expect(returned).not.toBeNull();
  expect(page.container.querySelector(PLAYING)).toBe(returned);
});

it('retains the first frame beyond 220 ms for the matching write acknowledgement', async () => {
  vi.useFakeTimers();
  const page = startReturn({ delayed: true });
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(600));
  const neighbor = page.container.querySelector<HTMLElement>('[data-motion-row="$b"]')!;
  expect(neighbor.style.translate).toMatch(/^0px 100px$/);
  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
  expect(page.container.querySelector(PLAYING)).toBeNull();
  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a');
  await act(() => vi.advanceTimersByTimeAsync(LONGEST_PLAY_MS - 600));
  expect(page.container.querySelector(PLAYING)).not.toBeNull();
});

it('unblocks the live layout after a stalled write and never replays its late receipt', async () => {
  vi.useFakeTimers();
  const page = startReturn({ delayed: true });
  resolveAndBack(page);
  const departure = () => page.container.querySelector(DEPARTURE);
  const neighbor = page.container.querySelector<HTMLElement>('[data-motion-row="$b"]')!;
  await act(() => vi.advanceTimersByTimeAsync(LONGEST_PLAY_MS - 1));
  expect(departure()?.textContent).toContain('$a');
  expect(neighbor.style.translate).toBe('0px 100px');
  expect(neighbor.style.zIndex).toBe('1');
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(departure()).toBeNull();
  expect(neighbor.style.translate).toBe('');
  expect(neighbor.style.transition).toBe('');
  expect(neighbor.style.zIndex).toBe('');

  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(departure()).toBeNull();
});

it('does not replay if Show beside already exposed the overview', async () => {
  const page = startReturn({ beside: true });
  click(page, 'Resolve');
  click(page, 'Show beside');
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  click(page, 'Back');
  await act(() => new Promise<void>((next) => requestAnimationFrame(() => next())));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('holds the Later column in its pre-resolve position and width when Working becomes the first Done rail', async () => {
  vi.useFakeTimers();
  state.lastInBucket = true;
  state.working = ['$a'];
  const page = startReturn({ layout: 'columns', delayed: true });
  resolveAndBack(page);
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
  const later = page.container.querySelector<HTMLElement>('[data-compact-column="later"]')!;
  expect(later.style.translate).toMatch(/^355px( 0px)?$/);
  expect(later.style.inlineSize).toBe('345px');
  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(later.style.transition).toContain('710ms');
  const done = page.container.querySelector<HTMLElement>('[data-compact-column="done"]')!;
  expect(done.querySelector('[data-compact-column-rail]')?.getAttribute('aria-expanded')).toBe(
    'false'
  );
  expect(done.querySelector('[data-motion-row]')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(later.style.inlineSize).toBe('');
  expect(later.style.translate).toBe('');
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('drops a held departure when its write fails', async () => {
  vi.useFakeTimers();
  const page = startReturn({ delayed: true });
  resolveAndBack(page);
  expect(page.container.querySelector(DEPARTURE)).not.toBeNull();
  act(() => acknowledge(false));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('does not fold a retained resolved card when it later ages out of the same filter', async () => {
  vi.useFakeTimers();
  const page = startReturn({ includeDone: true });
  resolveAndBack(page);
  expect(page.container.querySelector('[data-motion-row="$a"]')).not.toBeNull();
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  click(page, 'Advance time filter');
  expect(page.container.querySelector('[data-motion-row="$a"]')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it.each(['list', 'columns'] as const)(
  'cancels a held %s departure when its viewport scrolls before acknowledgement',
  async (layout) => {
    vi.useFakeTimers();
    const page = startReturn({ layout, delayed: true });
    resolveAndBack(page);
    await act(() => vi.advanceTimersByTimeAsync(32));
    expect(page.container.querySelector(DEPARTURE)).not.toBeNull();
    const selector =
      layout === 'list' ? '[data-compact-room-view]' : '[data-compact-column-body="working"]';
    const view = page.container.querySelector<HTMLElement>(selector)!;
    view.scrollTop = 40;
    fireEvent.scroll(view);
    expect(page.container.querySelector(DEPARTURE)).toBeNull();
    act(() => acknowledge(true));
    await act(() => vi.advanceTimersByTimeAsync(32));
    expect(page.container.querySelector(DEPARTURE)).toBeNull();
  }
);

it('uses the returning Columns viewport to clip and center the check at saved scroll', async () => {
  vi.useFakeTimers();
  const boardIn = (host: HTMLElement) =>
    host.querySelector<HTMLElement>('[data-compact-columns-board]')!;
  const page = startReturn({ layout: 'columns' }, (host) => {
    const board = boardIn(host);
    const rect = motion.rects.getMockImplementation()!;
    motion.rects.mockImplementation(function (this: HTMLElement) {
      if (this !== board && this.matches('[data-compact-columns-board]'))
        return new DOMRect(20, 0, 280, 600);
      if (this.matches('[data-compact-column-body="working"]')) return new DOMRect(0, 40, 320, 560);
      return rect.call(this);
    });
    board.scrollLeft = 180;
    fireEvent.scroll(board);
  });
  resolveAndBack(page);
  const board = boardIn(page.container);
  expect(board.scrollLeft).toBe(180);
  await act(() => vi.advanceTimersByTimeAsync(64));
  const cue = page.container.querySelector<HTMLElement>(PLAYING);
  expect(cue?.style.clipPath).toBe('inset(40px 0px 0px 20px)');
  expect(cue?.style.getPropertyValue('--resolve-return-check-center')).toBe('70px');
  board.scrollLeft = 120;
  fireEvent.scroll(board);
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});
