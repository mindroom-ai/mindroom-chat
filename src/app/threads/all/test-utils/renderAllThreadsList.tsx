import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { ClientConfigProvider } from '../../../config/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import type { CrossRoomThreadIndexEntry } from '../../cross-room/crossRoomThreadIndex';
import { AllThreadsList, type AllThreadsListProps } from '../AllThreadsList';
import { SPACE_THREADS_TEST_NOW as NOW } from '../allThreads.test.shared';
import { useAllThreadsCardReturn } from '../useAllThreadsCardReturn';

function AllThreadsListWithReturn(props: AllThreadsListProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onViewport = useAllThreadsCardReturn({
    hostRef,
    ids: props.entryKeys,
    settled: props.isSettled,
    enabled: true,
    onViewport: props.onViewport,
  });
  return (
    <div ref={hostRef}>
      <AllThreadsList {...props} onViewport={onViewport} />
    </div>
  );
}

export const stubSectionControls = (
  foldedSections: AllThreadsListProps['sectionControls']['foldedSections'] = []
): AllThreadsListProps['sectionControls'] => ({
  foldedSections,
  laterSort: undefined,
  onToggleFold: vi.fn(),
  onReorder: vi.fn(),
});

export const renderAllThreadsList = ({
  mx,
  rooms,
  entries,
  props,
  store = createStore(),
  initialPath,
}: {
  mx: MatrixClient;
  rooms: readonly Room[];
  entries: readonly CrossRoomThreadIndexEntry[];
  props?: Partial<AllThreadsListProps>;
  store?: ReturnType<typeof createStore>;
  initialPath?: string;
}) => {
  const baseProps: AllThreadsListProps = {
    entryKeys: entries.map(({ key }) => key),
    entryByKey: new Map(entries.map((entry) => [entry.key, entry])),
    sectionControls: stubSectionControls(),
    roomsById: new Map(rooms.map((room) => [room.roomId, { room, name: room.name, kind: 'room' }])),
    showRoomBadge: true,
    snoozeNow: NOW,
    metaVersion: 1,
    showLoading: false,
    isSettled: true,
    scrollMemory: new Map(),
    scrollMemoryKey: '!space:example.org',
    onOpenThread: vi.fn<(roomId: string, threadRootId: string) => void>(),
    ...props,
  };
  const queryClient = new QueryClient();
  const wrap = (listProps: AllThreadsListProps) => (
    <ClientConfigProvider value={{}}>
      <QueryClientProvider client={queryClient}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <MatrixClientProvider value={mx}>
            <Provider store={store}>
              {initialPath ? (
                <MemoryRouter initialEntries={[initialPath]}>
                  <AllThreadsListWithReturn {...listProps} />
                </MemoryRouter>
              ) : (
                <AllThreadsList {...listProps} />
              )}
            </Provider>
          </MatrixClientProvider>
        </ScreenSizeProvider>
      </QueryClientProvider>
    </ClientConfigProvider>
  );
  const view = render(wrap(baseProps));
  return {
    ...view,
    store,
    roomsById: baseProps.roomsById,
    onOpenThread: baseProps.onOpenThread,
    shellOf: (roomId: string, rootId: string) =>
      view.container.querySelector<HTMLElement>(
        `[data-room-id="${roomId}"][data-scroll-anchor="${rootId}"]`
      )!,
    rerenderProps: (overrides: Partial<AllThreadsListProps>) =>
      view.rerender(wrap({ ...baseProps, ...overrides })),
  };
};
