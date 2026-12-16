import type { Room } from 'matrix-js-sdk';
import { vi } from 'vitest';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView, type CompactRoomViewProps } from './CompactRoomView';
import type { CompactThreadLayout } from './compactRoomSections';

export const ROOM_ID = '!room:example.org';

export const state = { pinned: [] as string[], resolved: false, lastInBucket: false };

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
  options?: Pick<CompactRoomViewProps, 'columnsMode' | 'filterScopeKey'>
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
  return standInForListMotion();
};
