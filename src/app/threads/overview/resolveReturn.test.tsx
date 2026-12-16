// @vitest-environment jsdom
import type { MatrixClient } from 'matrix-js-sdk';
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  list,
  ROOM_ID,
  room,
  setupCompactMotion,
  state,
} from './CompactRoomView.motion.test.shared';
import { prepareResolveReturn, useResolveReturnVisit } from './resolveReturnVisit';
import { withRoomThreadExitTargetState } from '../../routes/roomNavigateState';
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
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { stubColumnLayout } from './compactBlocks.test.shared';
import type { CompactThreadLayout } from './compactRoomSections';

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

type ReturnOptions = {
  layout?: CompactThreadLayout;
  undo?: boolean;
  delayed?: boolean;
  phone?: boolean;
  beside?: boolean;
  includeDone?: boolean;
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

function ReturningList({
  layout = 'list',
  undo,
  delayed,
  phone,
  beside,
  includeDone,
}: ReturnOptions) {
  useResolveReturnVisit(undefined);
  const location = useLocation();
  const navigate = useNavigate();
  const scrollMemory = useRef<ScrollAnchorMemory>(new Map());
  const [resolved, setResolved] = useState(false);
  const [besideShown, setBesideShown] = useState(false);
  const [agedOut, setAgedOut] = useState(false);
  const inThread = !!location.search;
  const overview = list(
    agedOut || (resolved && layout === 'list' && !includeDone) ? ['$b'] : ['$a', '$b'],
    false,
    (rootId) => {
      void navigate(`${phone ? '/home/!room:example.org/' : OVERVIEW}?threadId=${rootId}`, {
        state: withRoomThreadExitTargetState(undefined, {
          roomId: ROOM_ID,
          threadId: rootId,
          exitPath: OVERVIEW,
          ...(phone && { returnToOrigin: true }),
        }),
      });
    },
    layout,
    scrollMemory
  );
  const controls = (
    <ResolveControls
      resolve={() => {
        acknowledge = prepareResolveReturn(location, room, '$a', true, () => state.resolved)!;
        state.resolved = !undo;
        setResolved(!undo);
        if (!delayed) acknowledge(true);
      }}
      leave={() => void navigate(-1)}
      showBeside={beside ? () => setBesideShown(true) : undefined}
    />
  );
  if (!phone)
    return (
      <>
        {inThread && controls}
        {(!inThread || besideShown) && overview}
        {includeDone && !inThread && (
          <button type="button" onClick={() => setAgedOut(true)}>
            Advance time filter
          </button>
        )}
      </>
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
  if (options?.layout === 'columns') onTestFinished(stubColumnLayout());
  if (options?.layout !== 'columns') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {
          /* jsdom has no layout */
        }
        disconnect() {
          /* jsdom has no layout */
        }
      }
    );
  }
  const rect = motion.rects.getMockImplementation()!;
  motion.rects.mockImplementation(function (this: HTMLElement) {
    if (state.lastInBucket && this.hasAttribute('data-compact-column')) {
      const id = this.dataset.compactColumn;
      if (id === 'done') return new DOMRect(660, 0, 40, 600);
      if (id === 'later' && state.resolved) return new DOMRect(0, 0, 650, 600);
      return new DOMRect(id === 'working' ? 0 : 355, 0, 345, 600);
    }
    return this.matches(
      '[data-compact-room-view], [data-compact-room-list], [data-compact-columns-board], [data-compact-column-body], [data-all-threads-stage]'
    )
      ? new DOMRect(0, 0, state.lastInBucket ? 700 : 300, 600)
      : rect.call(this);
  });
  const page = render(
    <MemoryRouter initialEntries={[OVERVIEW]}>
      <ReturningList {...options} />
    </MemoryRouter>
  );
  beforeOpen?.(page.container);
  fireEvent.click(page.container.querySelector('[data-thread-root-id="$a"]')!);
  return page;
};

const click = (page: ReturnType<typeof render>, name: string) =>
  fireEvent.click(page.getByRole('button', { name }));

it.each(['list', 'group', 'columns'] as const)(
  'shows the card before its neighbour glides after returning to %s',
  async (layout) => {
    const page = startReturn({ layout });
    click(page, 'Resolve');
    click(page, 'Back');
    const departure = () => page.container.querySelector(DEPARTURE);
    await waitFor(() => expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a'));
    expect(departure()?.textContent).toContain('$a');
    expect(departure()?.hasAttribute('inert')).toBe(true);
    expect(departure()?.getAttribute('aria-hidden')).toBe('true');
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

it('does not replay a receipt after Undo or an ordinary Back', async () => {
  const page = startReturn({ undo: true });
  click(page, 'Resolve');
  click(page, 'Back');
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
  expect(page.container.querySelector(PLAYING)).toBe(departure());
});

it('retains the first frame beyond 220 ms for the matching write acknowledgement', async () => {
  vi.useFakeTimers();
  const page = startReturn({ delayed: true });
  click(page, 'Resolve');
  click(page, 'Back');
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(page.container.querySelector(DEPARTURE)?.textContent).toContain('$a');
  expect(page.container.querySelector(PLAYING)).toBeNull();
  act(() => acknowledge(true));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING)?.textContent).toContain('$a');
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
  const page = startReturn({ layout: 'columns', delayed: true });
  click(page, 'Resolve');
  click(page, 'Back');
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
  click(page, 'Resolve');
  click(page, 'Back');
  expect(page.container.querySelector(DEPARTURE)).not.toBeNull();
  act(() => acknowledge(false));
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});

it('does not fold a retained resolved card when it later ages out of the same filter', async () => {
  vi.useFakeTimers();
  const page = startReturn({ includeDone: true });
  click(page, 'Resolve');
  click(page, 'Back');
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
    click(page, 'Resolve');
    click(page, 'Back');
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

it('starts the fold after the board restores its saved scroll and cancels on subsequent movement', async () => {
  vi.useFakeTimers();
  const boardIn = (host: HTMLElement) =>
    host.querySelector<HTMLElement>('[data-compact-columns-board]')!;
  const page = startReturn({ layout: 'columns' }, (host) => {
    const board = boardIn(host);
    board.scrollLeft = 180;
    fireEvent.scroll(board);
  });
  expect(boardIn(page.container)).toBeNull();
  click(page, 'Resolve');
  click(page, 'Back');
  const board = boardIn(page.container);
  expect(board.scrollLeft).toBe(180);
  expect(page.container.querySelector(DEPARTURE)).not.toBeNull();
  // jsdom does not queue the native scroll notification for the board's layout-effect write.
  fireEvent.scroll(board);
  await act(() => vi.advanceTimersByTimeAsync(32));
  expect(page.container.querySelector(PLAYING)).not.toBeNull();

  board.scrollLeft = 120;
  fireEvent.scroll(board);
  expect(page.container.querySelector(DEPARTURE)).toBeNull();
});
