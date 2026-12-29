import { lazy, Suspense } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { classifyThreadWorkflow } from '../event-store/threads/threadWorkflow';
import { PowerLevelsContextProvider, usePowerLevels } from '../matrix/hooks/usePowerLevels';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { mDirectAtom } from '../matrix/state/mDirectList';
import type { ThreadActionsMenuProps } from './ThreadActionsMenu';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { isLiveThreadBucket, isLiveThreadRoom } from './page/liveThreadWorkflow';

const ThreadActionsMenu = lazy(() =>
  import('./ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

/** Open on demand; cards and sidebar entries outside the room provide the actual row's power. */
export function LazyThreadActionsMenu({
  ownPower = false,
  ...props
}: Omit<ThreadActionsMenuProps, 'sidebarPin'> & { ownPower?: boolean }) {
  const { room, rootId, threadRecord } = props;
  const [{ pinnedThreadKeys }, updateSidebar] = useAtom(
    makeThreadSidebarPreferencesAtom(room.myUserId)
  );
  const threadKey = getCrossRoomThreadIndexKey(room.roomId, rootId);
  const directRoomIds = useAtomValue(mDirectAtom);
  const navigationRoomIds = useAtomValue(navigationRoomsAtom);
  const indexed = useAtomValue(crossRoomThreadIndexAtom).entries.get(threadKey);
  const pinned = pinnedThreadKeys.includes(threadKey);
  // Use the displayed workflow (including waiting signals and triggers). Pinning revives Quiet.
  // An old pin remains removable even if the room cannot appear in Live anymore.
  const status = threadRecord?.status ?? indexed?.threadRecord.status;
  const offerPin =
    pinned ||
    (indexed &&
      status &&
      !status.isIgnored &&
      navigationRoomIds.includes(room.roomId) &&
      isLiveThreadRoom(room, directRoomIds) &&
      isLiveThreadBucket(classifyThreadWorkflow(status, Date.now())));
  const menu = (
    <Suspense fallback={null}>
      <ThreadActionsMenu
        {...props}
        sidebarPin={
          offerPin
            ? {
                pinned,
                onToggle: () => updateSidebar({ type: 'TOGGLE_PIN', threadKey }),
              }
            : undefined
        }
      />
    </Suspense>
  );
  return ownPower ? <ThreadMenuRoomPower room={room}>{menu}</ThreadMenuRoomPower> : menu;
}

function ThreadMenuRoomPower({
  room,
  children,
}: {
  room: ThreadActionsMenuProps['room'];
  children: React.ReactNode;
}) {
  return (
    <PowerLevelsContextProvider value={usePowerLevels(room)}>{children}</PowerLevelsContextProvider>
  );
}
