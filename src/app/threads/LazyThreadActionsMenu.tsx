import { lazy, Suspense, useLayoutEffect } from 'react';
import { stopPropagation } from '../lib/keyboard';
import { PowerLevelsContextProvider, usePowerLevels } from '../matrix/hooks/usePowerLevels';
import type { ThreadActionsMenuProps } from './ThreadActionsMenu';

const ThreadActionsMenu = lazy(() =>
  import('./ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

function PendingThreadActionsMenu({ onClose }: Pick<ThreadActionsMenuProps, 'onClose'>) {
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const dismiss = () => onClose();
    const onClick = (event: MouseEvent) => {
      if (event.detail === 0) dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && stopPropagation(event)) {
        event.preventDefault();
        dismiss();
      } else if (event.key === 'Tab' && !event.defaultPrevented) dismiss();
    };
    // A new press or keyboard activation dismisses the menu, not the release that opened it.
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);
  return <span hidden data-pending-overlay="" />;
}

/** Open on demand; cards and sidebar entries outside the room provide the actual row's power. */
export function LazyThreadActionsMenu({
  ownPower = false,
  ...props
}: ThreadActionsMenuProps & { ownPower?: boolean }) {
  const menu = (
    <Suspense fallback={<PendingThreadActionsMenu onClose={props.onClose} />}>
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
