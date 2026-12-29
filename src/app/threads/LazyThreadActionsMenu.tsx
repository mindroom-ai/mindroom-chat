import { lazy, Suspense } from 'react';
import { PowerLevelsContextProvider, usePowerLevels } from '../matrix/hooks/usePowerLevels';
import type { ThreadActionsMenuProps } from './ThreadActionsMenu';

const ThreadActionsMenu = lazy(() =>
  import('./ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

/** Open on demand; cards and sidebar entries outside the room provide the actual row's power. */
export function LazyThreadActionsMenu({
  ownPower = false,
  ...props
}: ThreadActionsMenuProps & { ownPower?: boolean }) {
  const menu = (
    <Suspense fallback={null}>
      <ThreadActionsMenu {...props} />
    </Suspense>
  );
  return ownPower ? <ThreadMenuRoomPower room={props.room}>{menu}</ThreadMenuRoomPower> : menu;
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
