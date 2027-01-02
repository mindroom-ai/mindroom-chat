import { useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { matchPath, parsePath } from 'react-router-dom';
import { installIndexedDbLossRecovery } from '../account/lifecycle/indexedDbLossRecovery';
import { readCachedClientConfig } from '../config/ClientConfigLoader';
import { isBundledApp } from '../lib/nativeShell';
import { getActiveSession } from '../matrix/session/sessions';
import { AUTH_PAGE_PATHS } from '../routes/brandedRoutes';
import { getAppRouterAddressing } from '../routes/pathUtils';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { createLiveTab } from './liveTab';

const addAccountOpen = () => {
  if (!getActiveSession()) return false;
  const { hashMode, basename } = getAppRouterAddressing(readCachedClientConfig()?.hashRouter);
  const { pathname, hash } = window.location;
  const part = hashMode ? (parsePath(hash.slice(1)).pathname ?? '/') : pathname;
  const path = part.startsWith('/') ? part : `/${part}`;
  return Object.values(AUTH_PAGE_PATHS).some(
    (route) => !!matchPath(`${basename.replace(/\/$/, '')}${route}`, path)
  );
};

let liveTab: ReturnType<typeof createLiveTab> | undefined;
export const startLiveTab = () =>
  (liveTab ??= createLiveTab(
    // Auxiliary windows are bundled. A web pathname alone can still route to Chat in hash mode.
    isBundledApp() ? undefined : navigator.locks,
    () => getActiveSession()?.sessionId,
    installIndexedDbLossRecovery,
    addAccountOpen
  ));
export const takePreviousTabSession = () => liveTab?.takePreviousSessionId();
export const watchLiveTabWork = (check: () => boolean) => liveTab?.watchWork(check);
const subscribe = (listener: () => void) => liveTab?.subscribe(listener) ?? (() => undefined);
const getSnapshot = () => liveTab?.getSnapshot() ?? 'starting';

export function LiveTabGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const status = useSyncExternalStore(subscribe, getSnapshot);
  if (status === 'starting') return <MindRoomSplashScreen />;
  if (status === 'live') return children;

  const force = status === 'busy';
  const detail = force
    ? 'sharedUi.clientRoot.pausedTabBusy'
    : status === 'waiting'
      ? 'sharedUi.clientRoot.pausedTabWaiting'
      : 'sharedUi.clientRoot.pausedTab';
  const label = force ? 'sharedUi.clientRoot.useHereAnyway' : 'sharedUi.clientRoot.useHere';
  return (
    <SplashScreen>
      <Box grow="Yes" alignItems="Center" justifyContent="Center">
        <Dialog
          style={{
            display: 'grid',
            gap: config.space.S300,
            padding: config.space.S400,
            maxWidth: 'min(27.5rem, 92%)',
          }}
        >
          <Text as="h2" size="H4">
            {t('sharedUi.clientRoot.pausedTabTitle')}
          </Text>
          <Text role="status" size="T300">
            {t(detail)}
          </Text>
          <KitButton size="lg" fullWidth tone="primary" onClick={() => liveTab?.bid(force)}>
            {t(label)}
          </KitButton>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}
