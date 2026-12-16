// @vitest-environment jsdom
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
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
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView } from './CompactRoomView';
import { stubColumnLayout } from './compactBlocks.test.shared';
import type { CompactThreadLayout } from './compactRoomSections';

const ROOM_ID = '!room:example.org';

const state = vi.hoisted(() => ({ pinned: [] as string[], resolved: false, lastInBucket: false }));

const viewModel = (threadRootId: string): CompactThreadCardViewModel => ({
  id: { roomId: ROOM_ID, threadRootId },
  titleText: threadRootId,
  displayTitleText: threadRootId,
  previewText: 'No replies yet',
  messageCount: 0,
  messageCountLabel: '0 replies',
  messageCountText: '0',
  attentionState: 'idle',
  attentionStatusText: 'Idle',
  participants: [],
  tags: [],
  isResolved: state.resolved && threadRootId === '$a',
  isUnread: false,
  isStreaming: false,
});

vi.mock('./compactThreadCardViewModel', () => ({
  useCompactThreadCardViewModels: ({ threadRootIds }: { threadRootIds: string[] }) =>
    threadRootIds.map(viewModel),
}));
vi.mock('../tags/useRoomThreadTags', () => ({
  useToggleThreadResolution: () => ({
    canToggle: false,
    setResolved: vi.fn(),
    updatingThreadRootIds: new Set(),
    error: undefined,
  }),
}));
vi.mock('../../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({
    canPin: true,
    pinnedEventIds: state.pinned,
    setPinned: vi.fn(),
    updating: false,
    error: undefined,
  }),
}));
vi.mock('../useInitializeShownThread', () => ({ useInitializeShownThread: () => undefined }));
vi.mock('./useThreadRootLiveCallRow', () => ({ useThreadRootLiveCallRow: () => undefined }));
vi.mock('./ThreadCardBadges', () => ({ ThreadCardBadges: () => null }));
vi.mock('./ThreadCardDetails', () => ({ ThreadCardDetails: () => null }));
vi.mock('../../ui/InsetScrollbar', () => ({ InsetScrollbar: () => null }));
vi.mock('../ThreadActionsMenu', () => ({ ThreadActionsMenu: () => null }));
vi.mock('../../i18n/useRelativeTime', () => ({ useRelativeTime: () => '' }));
// The sections read the threads' signals, whose modules load the app's translations.
vi.mock('./useCompactThreadSections', () => ({
  useCompactThreadSections: ({ now }: { now?: number }) =>
    now === undefined
      ? undefined
      : {
          sections: state.lastInBucket
            ? [
                ...(state.resolved ? [] : [{ id: 'working', rootIds: ['$a'] }]),
                { id: 'later', rootIds: ['$b'] },
                ...(state.resolved ? [{ id: 'done', rootIds: ['$a'] }] : []),
              ]
            : state.resolved
              ? [
                  { id: 'working', rootIds: ['$b'] },
                  { id: 'done', rootIds: ['$a'] },
                ]
              : [{ id: 'working', rootIds: ['$a', '$b'] }],
        },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

const room = {
  roomId: ROOM_ID,
  getLiveTimeline: () => ({ getState: () => undefined }),
} as unknown as Room;
const list = (
  threadRootIds: string[],
  filterBarShown = false,
  onThreadClick: (id: string) => void = vi.fn(),
  layout: CompactThreadLayout = 'list'
) => (
  <CompactRoomView
    room={room}
    filterBarShown={filterBarShown}
    sectionsNow={layout === 'list' ? undefined : 1}
    columnsMode={layout === 'columns'}
    threadRootIds={threadRootIds}
    threadRecordMap={
      new Map([
        // The index retains the projected record when the Time or status filter drops its key.
        ['$a', { status: { isResolved: state.resolved } } as ThreadRecord],
      ])
    }
    onThreadClick={onThreadClick}
    compactRoomScrollStateRef={{ current: new Map() }}
  />
);

let motion: ReturnType<typeof standInForListMotion>;
/** The cards whose moving part glided. */
const glided = () =>
  motion.glided().map((rootId) => {
    const row = document.querySelector<HTMLElement>(`[data-motion-row="${rootId}"]`)!;
    // Only the moving part transitions; the scroll anchor stays put.
    expect(row.style.translate).toBe('none');
    expect(row.hasAttribute('data-scroll-anchor')).toBe(false);
    expect(row.parentElement?.style.transition).toBe('');
    return row.parentElement?.getAttribute('data-scroll-anchor');
  });

beforeEach(() => {
  state.pinned = [];
  state.resolved = false;
  state.lastInBucket = false;
  motion = standInForListMotion();
});

afterEach(() => {
  act(() => skipActiveLiveSlide(false));
  cleanup();
  vi.unstubAllGlobals();
  motion.restore();
  vi.useRealTimers();
});

describe('the compact thread list in motion', () => {
  it('glides the cards after one that left, and fades that one where it stood', () => {
    const { rerender } = render(list(['$a', '$b', '$c']));
    rerender(list(['$a', '$c']));

    expect(glided()).toEqual(['$c']);
    const [left] = motion.left();
    expect(left?.textContent).toContain('$b');
    expect(left?.style.opacity).toBe('0');
    // The card that fades is no card to the list: nothing restores the scroll against it.
    expect(left?.closest('[data-scroll-anchor]')).toBeNull();
    expect(left?.querySelector('[data-scroll-anchor]')).toBeNull();
  });

  it('glides two cards that swap', () => {
    const { rerender } = render(list(['$a', '$b']));
    rerender(list(['$b', '$a']));

    expect(glided().sort()).toEqual(['$a', '$b']);
  });

  it('reads the cards when the filter bar comes or goes, which moves them all', () => {
    /** How often a card's moving part was measured. */
    const readsOfCards = () =>
      motion.rects.mock.contexts.filter((element) =>
        (element as HTMLElement).hasAttribute('data-motion-row')
      ).length;
    const { rerender } = render(list(['$a', '$b']));
    motion.rects.mockClear();
    rerender(list(['$a', '$b']));
    expect(readsOfCards()).toBe(0);

    rerender(list(['$a', '$b'], true));

    // Before the change and after it, to play each card from where it was.
    expect(readsOfCards()).toBeGreaterThan(0);
  });

  it('glides a card into the Pinned section', () => {
    const { rerender } = render(list(['$a', '$b', '$c']));
    state.pinned = ['$c'];
    rerender(list(['$a', '$b', '$c']));

    expect(glided().sort()).toEqual(['$a', '$b', '$c']);
  });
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
    layout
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

const startReturn = (options?: ReturnOptions) => {
  if (options?.layout === 'columns') onTestFinished(stubColumnLayout());
  if (options?.phone)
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
