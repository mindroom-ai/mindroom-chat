import { useCallback, useRef, type ReactNode } from 'react';
import { useStore } from 'jotai';
import {
  resolveDestination,
  type DestinationRequest,
  type ResolvedDestination,
} from '../../destinations/destinationRegistry';
import { DestinationNavigatorContext, type RoomDestinationHost } from '../destinationContext';
import { openRoomDestinationDialog } from '../roomDestinationDialogs';
import { openRoomSettingsDestination } from '../roomSettingsState';
import { helpMenuOpenAtom } from '../tourState';
import { createSpaceModalAtom } from '../createSpaceModal';
import { desktopAccessModalAtom } from '../desktopAccessModal';
import { openSettingsDestination } from '../settingsModal';

/** Mounts the destination ports in isolated renderer tests without a full signed-in shell. */
export function DestinationTestProvider({
  children,
  navigate,
}: {
  children: ReactNode;
  navigate?: (path: string) => void;
}) {
  const store = useStore();
  const host = useRef<RoomDestinationHost>(undefined);
  const registerRoom = useCallback((room: RoomDestinationHost) => {
    host.current = room;
    return () => {
      if (host.current === room) host.current = undefined;
    };
  }, []);
  const denied = (target: ResolvedDestination, intent: DestinationRequest) => {
    const room = host.current;
    if (
      room?.controlling &&
      intent.initiator === 'agent' &&
      !(target.id === 'room/panel/computer' && intent.senderAgentUserId === room.controlledAgent)
    )
      return 'locked';
    return room?.evaluate(target, intent);
  };
  return (
    <DestinationNavigatorContext
      value={{
        open: (intent) => {
          const { destination, params, source, opener } = intent;
          const target = resolveDestination(destination, params);
          if (!target.ok || denied(target, intent)) return;
          if (openSettingsDestination(store, target, intent.settingsRequestId)) return;
          if (target.path) navigate?.(target.path);
          else if (target.id === 'dialog/create-space')
            store.set(createSpaceModalAtom, { navigateOnCreate: intent.navigateOnCreate });
          else if (target.id === 'dialog/desktop-access')
            store.set(desktopAccessModalAtom, { roomId: source?.roomId });
          else if (host.current) host.current.open(target, intent);
          else if (target.id === 'menu/help') store.set(helpMenuOpenAtom, true);
          else if (source?.roomId) {
            if (!openRoomSettingsDestination(store, source.roomId, target))
              openRoomDestinationDialog(store, source.roomId, target, opener);
          }
        },
        openHref: () => true,
        evaluate: (intent) => {
          const target = resolveDestination(intent.destination, intent.params);
          return target.ok ? denied(target, intent) : target.code;
        },
        registerRoom,
      }}
    >
      {children}
    </DestinationNavigatorContext>
  );
}
