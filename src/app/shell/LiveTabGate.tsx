import { useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { installIndexedDbLossRecovery } from '../account/lifecycle/indexedDbLossRecovery';
import { isBundledApp } from '../lib/nativeShell';
import { getActiveSession } from '../matrix/session/sessions';
import { isAuxiliaryWindowPath } from '../routes/pathUtils';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { leavePage, readInviteFragment } from '../../boot/inviteFragment';
import { createLiveTab } from './liveTab';

let liveTab: ReturnType<typeof createLiveTab> | undefined;
export const startLiveTab = () =>
  (liveTab ??= createLiveTab(
    isBundledApp() || isAuxiliaryWindowPath(window.location.pathname) ? undefined : navigator.locks,
    () => getActiveSession()?.sessionId,
    installIndexedDbLossRecovery
  ));
export const takePreviousTabSession = () => liveTab?.takePreviousSessionId();
const subscribe = (listener: () => void) => liveTab?.subscribe(listener) ?? (() => undefined);
const getSnapshot = () => liveTab?.getSnapshot() ?? 'starting';

export const reloadPausedTab = () => {
  const status = getSnapshot();
  if (status !== 'paused' && status !== 'busy') return;
  const { code } = readInviteFragment(window.location.hash);
  if (!code) leavePage();
};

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
