import { EventEmitter } from 'node:events';
import { cleanup } from '@testing-library/react';
import { createStore, Provider, useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { ComponentProps } from 'react';
import { vi } from 'vitest';
import {
  ALL_THREADS_SCOPE_KEY,
  getSpaceThreadsDraftKey,
  spaceThreadsHasDraftAtom,
} from '../../../composer/roomInputDrafts';
import { ScreenSize, ScreenSizeProvider } from '../../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import { AllThreadsComposer } from '../AllThreadsComposer';
import { clearAllThreadsLastDestinationStore } from '../allThreadsLastDestination';
import { ALL_THREADS_SCOPE, type ThreadRoomItem } from '../roomCatalog';
import { makeFakeRoom } from './fakeRoom';

export const ME = '@example:example.org';
export const draftKey = getSpaceThreadsDraftKey(ME, ALL_THREADS_SCOPE_KEY);
const client = Object.assign(new EventEmitter(), {
  getSafeUserId: () => ME,
  getRoom: () => null,
}) as unknown as MatrixClient;

export const hasDraftAtom = spaceThreadsHasDraftAtom(draftKey);
function Composer(props: Omit<ComponentProps<typeof AllThreadsComposer>, 'draftKey' | 'hasDraft'>) {
  return (
    <AllThreadsComposer {...props} draftKey={draftKey} hasDraft={useAtomValue(hasDraftAtom)} />
  );
}

export const makeDock = (store = createStore()) => {
  const onThreadCreated = vi.fn();
  const dock = (
    roomIds: string[],
    activeRoomIds = roomIds,
    roomOverride?: Room,
    agentFilter?: ComponentProps<typeof Composer>['agentFilter']
  ) => {
    const rooms = roomIds.map((roomId): ThreadRoomItem => ({
      room: roomOverride?.roomId === roomId ? roomOverride : makeFakeRoom(roomId, roomId),
      name: roomId,
      badgeLabel: roomId,
      kind: 'room',
      ancestorSpaceIds: [],
    }));
    return (
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <Composer
              scope={ALL_THREADS_SCOPE}
              roomsById={new Map(rooms.map((item) => [item.room.roomId, item]))}
              activeRoomIds={activeRoomIds}
              agentFilter={agentFilter}
              fileDropContainerRef={{ current: null }}
              onThreadCreated={onThreadCreated}
            />
          </ScreenSizeProvider>
        </MatrixClientProvider>
      </Provider>
    );
  };
  return { dock, onThreadCreated };
};

export const cleanupDock = () => {
  cleanup();
  clearAllThreadsLastDestinationStore(ME);
  localStorage.clear();
};
