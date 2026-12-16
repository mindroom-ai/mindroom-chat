// @vitest-environment jsdom
import type { Room } from 'matrix-js-sdk';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { prepareResolveReturn, useResolveReturnVisit } from './resolveReturnVisit';
import { withRoomThreadExitTargetState } from '../../routes/roomNavigateState';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView } from './CompactRoomView';
import { stubColumnLayout } from './compactBlocks.test.shared';
import type { CompactThreadLayout } from './compactRoomSections';

const ROOM_ID = '!room:example.org';

const state = vi.hoisted(() => ({ pinned: [] as string[], resolved: false }));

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
          sections: state.resolved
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
    threadRecordMap={new Map()}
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
  motion = standInForListMotion();
});

afterEach(() => {
  cleanup();
  motion.restore();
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

function ReturningList({
  layout = 'list',
  undo = false,
}: {
  layout?: CompactThreadLayout;
  undo?: boolean;
}) {
  useResolveReturnVisit(undefined);
  const location = useLocation();
  const navigate = useNavigate();
  const [resolved, setResolved] = useState(false);
  if (location.search) {
    const leave = () => {
      void navigate(-1);
    };
    return (
      <>
        <button type="button" onClick={leave}>
          Back
        </button>
        <button
          type="button"
          onClick={() => {
            prepareResolveReturn(room, '$a', true, () => state.resolved)?.();
            state.resolved = !undo;
            setResolved(!undo);
            leave();
          }}
        >
          Resolve and return
        </button>
      </>
    );
  }
  return list(
    resolved && layout === 'list' ? ['$b'] : ['$a', '$b'],
    false,
    (rootId) => {
      void navigate(`?threadId=${rootId}`, {
        state: withRoomThreadExitTargetState(undefined, {
          roomId: ROOM_ID,
          threadId: rootId,
          exitPath: '/',
        }),
      });
    },
    layout
  );
}

const startReturn = (options?: Parameters<typeof ReturningList>[0]) => {
  if (options?.layout === 'columns') onTestFinished(stubColumnLayout());
  const rect = motion.rects.getMockImplementation()!;
  motion.rects.mockImplementation(function (this: HTMLElement) {
    return this.matches(
      '[data-compact-room-view], [data-compact-room-list], [data-compact-columns-board], [data-compact-column-body]'
    )
      ? new DOMRect(0, 0, 300, 600)
      : rect.call(this);
  });
  const page = render(
    <MemoryRouter>
      <ReturningList {...options} />
    </MemoryRouter>
  );
  fireEvent.click(page.container.querySelector('[data-thread-root-id="$a"]')!);
  return page;
};

const DEPARTURE = '[data-resolve-return-departure]';

it.each(['list', 'group', 'columns'] as const)(
  'shows the card before its neighbour glides after returning to %s',
  async (layout) => {
    const page = startReturn({ layout });
    fireEvent.click(page.getByRole('button', { name: 'Resolve and return' }));
    const departure = () => page.container.querySelector(DEPARTURE);
    await waitFor(() => expect(departure()?.textContent).toContain('$a'));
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
  fireEvent.click(page.getByRole('button', { name: 'Resolve and return' }));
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
