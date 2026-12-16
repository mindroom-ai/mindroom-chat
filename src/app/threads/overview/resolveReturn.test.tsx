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
  stubBarInset,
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
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { CompactThreadLayout } from './compactRoomSections';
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
  beside?: boolean;
  includeDone?: boolean;
  measureColumns?: boolean;
  changedFilter?: boolean;
  stillResolved?: () => boolean;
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
  beside,
  includeDone,
  measureColumns,
  changedFilter,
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
    void navigate(-1);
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
      agedOut || (resolved && layout === 'list' && !includeDone) ? ['$b'] : ids,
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
        filterScopeKey: changedFilter && resolved ? 'last-week' : '',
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
        state.resolved = !undo;
        setResolved(!undo);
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
  let toolbarMeasured = false;
  const page = startReturn({ layout, delayed: true }, (host) => {
    if (layout === 'group') stubBarInset(motion, host, () => toolbarMeasured);
  });
  resolveAndBack(page);
  toolbarMeasured = true;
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
        ? vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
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
  (mode) => {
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
      expect(scroll).not.toHaveBeenCalled();
      expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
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
  const done = page.container.querySelector<HTMLElement>('[data-motion-row="$c"]')!;
  await act(() => vi.advanceTimersByTimeAsync(32));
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
  resolveAndBack(page);
  await waitFor(() =>
    expect(page.container.querySelector('[data-motion-row="$a"]')).not.toBeNull()
  );
  await act(() => new Promise<void>((next) => requestAnimationFrame(() => next())));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  fireEvent.click(page.container.querySelector('[data-thread-root-id="$a"]')!);
  fireEvent.click(page.getByRole('button', { name: 'Back' }));
  expect(page.container.querySelector('[data-motion-row="$a"]')).not.toBeNull();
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

it('holds the old card through a cancelled phone swipe and the live Back slide', async () => {
  vi.useFakeTimers();
  const page = startReturn({ phone: true });
  act(() => skipActiveLiveSlide()); // Finish the forward navigation before resolving.
  click(page, 'Resolve');
  click(page, 'Peek');
  const departure = () => page.container.querySelector(DEPARTURE);
  expect(departure()?.textContent).toContain('$a');
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(departure()?.hasAttribute('inert')).toBe(true);
  expect(page.container.querySelector(PLAYING)).toBeNull();
  act(() => settleSwipe());
  expect(departure()).toBeNull();

  click(page, 'Back');
  expect(departure()?.textContent).toContain('$a');
  expect(page.container.querySelector(PLAYING)).toBeNull();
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
  let measured = false;
  const page = startReturn({ delayed: true }, (host) => stubBarInset(motion, host, () => measured));
  resolveAndBack(page);
  measured = true;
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

it('holds the Later column in its old position and width when Working becomes the first Done rail', async () => {
  vi.useFakeTimers();
  state.lastInBucket = true;
  state.working = ['$a'];
  const page = startReturn({ layout: 'columns', delayed: true });
  resolveAndBack(page);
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

it.each([0, 500])('only retries the return when hidden (width: %s)', async (arrivalWidth) => {
  vi.useFakeTimers();
  let width = 300;
  const page = startReturn({ delayed: true }, () => {
    const rect = motion.rects.getMockImplementation()!;
    motion.rects.mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-compact-room-list')
        ? new DOMRect(0, 0, width, 600)
        : rect.call(this);
    });
  });
  click(page, 'Resolve');
  width = arrivalWidth;
  click(page, 'Back');
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
  width = 300;
  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING) !== null).toBe(arrivalWidth === 0);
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

it.each([
  { direction: 'ltr', top: 0, bottom: 60, inline: 20, center: '20px', gutter: '48px' },
  { direction: 'rtl', top: 60, bottom: 0, inline: 20, center: '80px', gutter: '48px' },
  { direction: 'ltr', top: 60, bottom: 0, inline: 0, center: '80px', gutter: '28px' },
])(
  'restores board scroll and centers the check in the clipped fold ($direction, $top, $inline)',
  async ({ direction, top, bottom, inline, center, gutter }) => {
    vi.useFakeTimers();
    const boardIn = (host: HTMLElement) =>
      host.querySelector<HTMLElement>('[data-compact-columns-board]')!;
    const page = startReturn({ layout: 'columns' }, (host) => {
      const board = boardIn(host);
      const row = host.querySelector<HTMLElement>('[data-motion-row="$a"]')!;
      const body = host.querySelector('[data-compact-column-body="working"]')!;
      row.style.direction = direction;
      Object.defineProperty(board, 'getBoundingClientRect', {
        value: () => new DOMRect(direction === 'rtl' ? inline : 0, 0, 300 - inline, 600),
      });
      Object.defineProperty(body, 'getBoundingClientRect', {
        value: () => new DOMRect(0, top, 320, bottom ? 100 - bottom : 600 - top),
      });
      board.scrollLeft = 180;
      fireEvent.scroll(board);
    });
    expect(boardIn(page.container)).toBeNull();
    resolveAndBack(page);
    const board = boardIn(page.container);
    expect(board.scrollLeft).toBe(180);
    const cue = page.container.querySelector<HTMLElement>(DEPARTURE);
    const clip = document.createElement('div').style;
    clip.clipPath = `inset(${top}px ${direction === 'ltr' ? inline : 0}px ${bottom}px ${direction === 'rtl' ? inline : 0}px)`;
    expect(cue?.style.clipPath).toBe(clip.clipPath);
    expect(cue?.style.getPropertyValue('--resolve-return-check-center')).toBe(center);
    expect(cue?.style.getPropertyValue('--resolve-return-check-gutter')).toBe(gutter);
    // jsdom does not queue the native scroll notification for the board's layout-effect write.
    fireEvent.scroll(board);
    await act(() => vi.advanceTimersByTimeAsync(32));
    expect(page.container.querySelector(PLAYING)).not.toBeNull();

    board.scrollLeft = 120;
    fireEvent.scroll(board);
    expect(page.container.querySelector(DEPARTURE)).toBeNull();
  }
);
