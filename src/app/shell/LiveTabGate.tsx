import { useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text, config } from 'folds';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useClientConfig } from '../config/useClientConfig';
import { deploymentThemesAtom, resolveDeploymentThemes } from '../theme/useTheme';
import { deploymentBranding } from '../ui/branding/deploymentBranding';
import { isBundledApp } from '../lib/nativeShell';
import { getActiveSession } from '../matrix/session/sessions';
import { isAuxiliaryWindowPath } from '../routes/pathUtils';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { createLiveTab } from './liveTab';

let liveTab: ReturnType<typeof createLiveTab>;
export const startLiveTab = (onLive: () => void) =>
  (liveTab ??= createLiveTab(
    isBundledApp() || isAuxiliaryWindowPath(window.location.pathname ?? '')
      ? undefined
      : navigator.locks,
    () => getActiveSession()?.sessionId,
    onLive
  ));
export const takePreviousTabSession = () => liveTab.takePreviousSessionId();

export function LiveTabGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const status = useSyncExternalStore(liveTab.subscribe, liveTab.getSnapshot);
  const clientConfig = useClientConfig();
  const { pageTitle } = deploymentBranding(clientConfig);
  const setDeploymentThemes = useSetAtom(deploymentThemesAtom);
  const deploymentThemes = resolveDeploymentThemes(clientConfig);
  useLayoutEffect(() => {
    if (pageTitle !== undefined) document.title = pageTitle;
  }, [pageTitle]);
  useLayoutEffect(
    () => setDeploymentThemes(deploymentThemes),
    [deploymentThemes, setDeploymentThemes]
  );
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
          <KitButton size="lg" fullWidth tone="primary" onClick={() => liveTab.bid(force)}>
            {t(label)}
          </KitButton>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}
