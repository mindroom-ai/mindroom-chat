import { useMemo, type ReactNode } from 'react';
import { useStore } from 'jotai';
import type { To } from 'react-router-dom';
import { useDestinationDispatch, type DestinationDispatchEnvironment } from '../../shell/destinationDispatch';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { DestinationNavigatorContext } from '../destinationContext';
import { openRoomDestinationDialog } from '../roomDestinationDialogs';
import { openRoomSettingsDestination } from '../roomSettingsState';

/** Mounts the production dispatcher with external room and router fixtures, not the signed-in shell. */
export function DestinationTestProvider({
  children,
  navigate,
}: {
  children: ReactNode;
  navigate?: (path: string) => void;
}) {
  const store = useStore();
  const environment = useMemo<DestinationDispatchEnvironment>(
    () => ({
      platform: 'desktop',
      settings: {
        native: true,
        capacitor: false,
        nativeIOS: false,
        nativeAndroid: false,
        diagnostics: true,
        localMindroom: true,
        serverAdmin: true,
        useSystemTheme: true,
        developerTools: true,
        errorReporting: true,
        railButtons: { help: true, search: true, threads: true, explore: true, createSpace: true },
        nativeUpdate: true,
        macApp: true,
        hasPlugins: true,
        desktopAccess: true,
        meetingCapture: true,
      },
      helpShown: true,
      canvasesShown: true,
      getRoom: () => ({ joined: true, space: false }),
      roomPath: getHomeRoomPath,
      navigate: (to: To | number) => {
        if (typeof to === 'string') navigate?.(to);
      },
      location: { pathname: '/', search: '', hash: '', state: null, key: 'test' },
      openUnhostedRoom: (roomId, target, { opener }, threadId) =>
        openRoomSettingsDestination(store, roomId, target) ||
        openRoomDestinationDialog(store, roomId, target, opener, threadId),
    }),
    [navigate, store]
  );
  const navigator = useDestinationDispatch(environment);
  return <DestinationNavigatorContext value={navigator}>{children}</DestinationNavigatorContext>;
}
