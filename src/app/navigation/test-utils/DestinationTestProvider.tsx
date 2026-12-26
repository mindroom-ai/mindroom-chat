import type { ReactNode } from 'react';
import { useStore } from 'jotai';
import { resolveDestination } from '../../destinations/destinationRegistry';
import { DestinationNavigatorContext } from '../destinationContext';
import { openRoomDestinationDialog } from '../roomDestinationDialogs';
import { openRoomSettingsDestination } from '../roomSettingsState';
import { helpMenuOpenAtom } from '../tourState';

/** Mounts the destination ports in isolated renderer tests without a full signed-in shell. */
export function DestinationTestProvider({ children }: { children: ReactNode }) {
  const store = useStore();
  return (
    <DestinationNavigatorContext
      value={{
        open: ({ destination, params, source, opener }) => {
          const target = resolveDestination(destination, params);
          if (!target.ok) return;
          if (target.id === 'menu/help') store.set(helpMenuOpenAtom, true);
          else if (source?.roomId) {
            if (!openRoomSettingsDestination(store, source.roomId, target))
              openRoomDestinationDialog(store, source.roomId, target, opener);
          }
        },
        openHref: () => undefined,
        evaluate: () => undefined,
        registerRoom: () => () => undefined,
      }}
    >
      {children}
    </DestinationNavigatorContext>
  );
}
