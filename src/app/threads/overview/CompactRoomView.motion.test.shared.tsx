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
    const working = state.resolved ? state.working.slice(1) : state.working;
    const done = state.resolved ? ['$a', ...state.done] : state.done;
    return {
      sections: [
        ...(working.length ? [{ id: 'working', rootIds: working }] : []),
        ...(state.lastInBucket ? [{ id: 'later', rootIds: ['$b'] }] : []),
        ...(done.length ? [{ id: 'done', rootIds: done }] : []),
      ],
    };
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

export const room = {
  roomId: ROOM_ID,
  getLiveTimeline: () => ({ getState: () => undefined }),
} as unknown as Room;
export const list = (
  threadRootIds: string[],
  filterBarShown = false,
  onThreadClick: (id: string) => void = vi.fn(),
  layout: CompactThreadLayout = 'list',
  compactRoomScrollStateRef: { current: ScrollAnchorMemory } = { current: new Map() },
  options?: Pick<CompactRoomViewProps, 'columnsMode' | 'filterScopeKey' | 'expandDone'>
) => (
  <CompactRoomView
    room={room}
    filterBarShown={filterBarShown}
    sectionsNow={layout === 'list' ? undefined : 1}
    columnsMode={layout === 'columns'}
    {...options}
    threadRootIds={threadRootIds}
    threadRecordMap={
      new Map([
        // The index retains the projected record when the Time or status filter drops its key.
        ['$a', { status: { isResolved: state.resolved } } as ThreadRecord],
      ])
    }
    onThreadClick={onThreadClick}
    compactRoomScrollStateRef={compactRoomScrollStateRef}
  />
);

export const setupCompactMotion = () => {
  state.pinned = [];
  state.resolved = false;
  state.lastInBucket = false;
  state.working = ['$a', '$b'];
  state.done = [];
  return standInForListMotion();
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
    if (state.lastInBucket && this.hasAttribute('data-compact-column')) {
      const id = this.dataset.compactColumn;
      if (id === 'done') return new DOMRect(660, 0, 40, 600);
      if (id === 'later' && state.resolved) return new DOMRect(0, 0, 650, 600);
      return new DOMRect(id === 'working' ? 0 : 355, 0, 345, 600);
    }
    const row = this.closest('[data-motion-row]');
    const done = row?.closest('[data-compact-column-body="done"]');
    if (done && row) {
      const index = [...done.querySelectorAll('[data-motion-row]')].indexOf(row);
      return new DOMRect(320, index * 100, 300, 100);
    }
    return this.matches(
      '[data-compact-room-view], [data-compact-room-list], [data-compact-columns-board], [data-compact-column-body], [data-all-threads-stage]'
    )
      ? new DOMRect(0, 0, state.lastInBucket || state.done.length ? 700 : 300, 600)
      : rect.call(this);
  });
};
