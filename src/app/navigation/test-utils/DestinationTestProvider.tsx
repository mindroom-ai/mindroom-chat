import { useMemo, useState, type ReactNode } from 'react';
import { useStore } from 'jotai';
import { useLocation, useNavigate, useNavigationType, type To } from 'react-router-dom';
import {
  useDestinationDispatch,
  type DestinationDispatchEnvironment,
} from '../../shell/destinationDispatch';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { DestinationNavigatorContext } from '../destinationContext';
import { openRoomDestinationDialog } from '../roomDestinationDialogs';
import { openRoomSettingsDestination } from '../roomSettingsState';
import { createUnsavedAnswers, UnsavedAnswersContext } from '../unsavedMessageAnswers';

type RouterEnvironment = Pick<DestinationDispatchEnvironment, 'location' | 'navigate' | 'action'>;

/** Mounts the production dispatcher with external room and router fixtures, not the signed-in shell. */
export function DestinationTestProvider({
  children,
  navigate,
  router,
}: {
  children?: ReactNode;
  navigate?: (path: string) => void;
  router?: RouterEnvironment;
}) {
  const store = useStore();
  const [unsavedAnswers] = useState(createUnsavedAnswers);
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
      ...router,
      openUnhostedRoom: (roomId, target, { opener }, threadId) =>
        openRoomSettingsDestination(store, roomId, target) ||
        openRoomDestinationDialog(store, roomId, target, opener, threadId),
    }),
    [navigate, router, store]
  );
  const navigator = useDestinationDispatch(environment, unsavedAnswers);
  return (
    <DestinationNavigatorContext value={navigator}>
      <UnsavedAnswersContext value={unsavedAnswers}>{children}</UnsavedAnswersContext>
    </DestinationNavigatorContext>
  );
}

/** Uses the test's actual router for both destination dispatch and location assertions. */
export function RoutedDestinationTestProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const action = useNavigationType();
  const router = useMemo(() => ({ location, navigate, action }), [location, navigate, action]);
  return <DestinationTestProvider router={router}>{children}</DestinationTestProvider>;
}
