import type { Room } from 'matrix-js-sdk';
import { onTestFinished, vi } from 'vitest';
import { stubColumnLayout } from './compactBlocks.test.shared';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView, type CompactRoomViewProps } from './CompactRoomView';
import type { CompactThreadLayout } from './compactRoomSections';

export const ROOM_ID = '!room:example.org';

export const state = {
  pinned: [] as string[],
  resolved: false,
  lastInBucket: false,
  working: ['$a', '$b'],
  needsYouActivityTs: undefined as ReadonlyMap<string, number> | undefined,
  done: [] as string[],
};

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
  isResolved: state.done.includes(threadRootId) || (state.resolved && threadRootId === '$a'),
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
  useCompactThreadSections: ({ now }: { now?: number }) => {
    if (now === undefined) return undefined;
    const needsYouActivityTs = state.needsYouActivityTs;
    const bucket = needsYouActivityTs ? 'needsYou' : 'working';
    const sections = (resolved: boolean) => {
      const working = resolved ? state.working.filter((id) => id !== '$a') : state.working;
      const done = resolved ? ['$a', ...state.done] : state.done;
      return [
        ...(working.length ? [{ id: bucket, rootIds: working }] : []),
        ...(state.lastInBucket ? [{ id: 'later', rootIds: ['$b'] }] : []),
        ...(done.length ? [{ id: 'done', rootIds: done }] : []),
      ];
    };
    return {
      sections: sections(state.resolved),
      needsYouActivityTs,
      beforeResolve: { sections: sections(false), needsYouActivityTs },
    };
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

export const room = {
  roomId: ROOM_ID,
  client: {},
  getLiveTimeline: () => ({ getState: () => undefined }),
} as unknown as Room;
export const list = (
  threadRootIds: string[],
  filterBarShown = false,
  onThreadClick: (id: string) => void = vi.fn(),
  layout: CompactThreadLayout = 'list',
  compactRoomScrollStateRef: { current: ScrollAnchorMemory } = { current: new Map() },
  options?: Pick<
    CompactRoomViewProps,
    | 'columnsMode'
    | 'filterScopeKey'
    | 'expandDone'
    | 'orderBeforeResolve'
    | 'listTimeBandsEnabled'
    | 'staleCleanup'
  > &
    Partial<Pick<CompactRoomViewProps, 'threadRecordMap'>>
) => (
  <CompactRoomView
    room={room}
    animateResolveDeparture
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
    {...options}
    onThreadClick={onThreadClick}
    compactRoomScrollStateRef={compactRoomScrollStateRef}
  />
);

export const setupCompactMotion = () => {
  state.pinned = [];
  state.resolved = false;
  state.lastInBucket = false;
  state.working = ['$a', '$b'];
  state.needsYouActivityTs = undefined;
  state.done = [];
  const motion = standInForListMotion();
  return {
    ...motion,
    stubStaleReducedRect: (row: HTMLElement) => {
      const rect = motion.rects.getMockImplementation()!;
      const { x, y, width, height } = rect.call(row);
      const dy = Number.parseFloat(row.style.translate.split(' ')[1] ?? '0');
      const painted = new DOMRect(x, y + dy, width, height);
      let flushed = false;
      // Reading layout with transitions off commits the release, even under the 0.01ms reset.
      motion.rects.mockImplementation(function (this: HTMLElement) {
        if (!row.style.translate && row.style.transition === 'none') flushed = true;
        return this === row && !flushed ? painted : rect.call(this);
      });
    },
  };
};

export const stubResolveReturnLayout = (
  motion: ReturnType<typeof setupCompactMotion>,
  columns: boolean,
  measureColumns: boolean
) => {
  if (columns) onTestFinished(stubColumnLayout());
  if (measureColumns) {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-measured-overview') ? 1000 : 0;
      });
    onTestFinished(() => void width.mockRestore());
  }
  if (!columns || measureColumns) {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
  }
  const rect = motion.rects.getMockImplementation()!;
  motion.rects.mockImplementation(function (this: HTMLElement) {
    const row = this.closest('[data-motion-row]');
    const column =
      columns && state.done.length && this.closest<HTMLElement>('[data-compact-column]');
    if (column) {
      const slots = [...column.parentElement!.querySelectorAll('[data-compact-column]')];
      const x = slots.indexOf(column) * 320 + (Number.parseFloat(column.style.translate) || 0);
      if (this === column)
        return new DOMRect(x, 0, Number.parseFloat(column.style.inlineSize) || 300, 600);
      if (row) {
        const index = [...column.querySelectorAll('[data-motion-row]')].indexOf(row);
        return new DOMRect(x, 50 + index * 100, 300, 100);
      }
    }
    if (state.lastInBucket && this.hasAttribute('data-compact-column')) {
      const id = this.dataset.compactColumn;
      if (id === 'done') return new DOMRect(660, 0, 40, 600);
      if (id === 'later' && !this.parentElement?.querySelector('[data-compact-column="working"]'))
        return new DOMRect(0, 0, 650, 600);
      return new DOMRect(id === 'working' ? 0 : 355, 0, 345, 600);
    }
    return this.matches(
      '[data-compact-room-view], [data-compact-room-list], [data-compact-columns-board], [data-compact-column-body], [data-all-threads-stage]'
    )
      ? new DOMRect(0, 0, state.lastInBucket || state.done.length ? 700 : 300, 600)
      : rect.call(this);
  });
};
