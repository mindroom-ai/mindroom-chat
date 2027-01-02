import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { installIndexedDbLossRecovery } from '../account/lifecycle/indexedDbLossRecovery';
import { isBundledApp } from '../lib/nativeShell';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveRootRouteRedirect } from '../navigation/routeSessionGuards';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { createLiveTab } from './liveTab';
// Ownership survives unmounting the signed-in tree.
let liveTab: ReturnType<typeof createLiveTab> | undefined;
let restorePath: string | undefined;
const startingTab = { subscribe: () => () => undefined, getSnapshot: () => 'starting' as const };
export const watchLiveTabWork = (check: () => boolean) => liveTab?.watchWork(check);
function PausedTab({ tab }: { tab: ReturnType<typeof createLiveTab> }) {
  const { t } = useTranslation();
  const status = tab.getSnapshot();
  const force = status === 'busy';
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
            {force
              ? t('sharedUi.clientRoot.pausedTabBusy')
              : status === 'waiting'
                ? t('sharedUi.clientRoot.pausedTabWaiting')
                : t('sharedUi.clientRoot.pausedTab')}
          </Text>
          <KitButton size="lg" fullWidth tone="primary" onClick={() => tab.bid(force)}>
            {force ? t('sharedUi.clientRoot.useHereAnyway') : t('sharedUi.clientRoot.useHere')}
          </KitButton>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}
export function LiveTabGate({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const { key } = useLocation();
  const navigate = useNavigate();
  const [tab, setTab] = useState(liveTab);
  const [restoringFrom, setRestoringFrom] = useState<string>();
  const { subscribe, getSnapshot } = tab ?? startingTab;
  const status = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (liveTab && globalThis.document?.visibilityState === 'visible') liveTab.bid();
  }, []);
  useEffect(() => {
    liveTab ??= createLiveTab(
      isBundledApp() ? undefined : globalThis.window?.navigator.locks,
      sessionId,
      (previous) => {
        const active = getActiveSession();
        if (active && active.sessionId !== previous)
          restorePath = resolveRootRouteRedirect(window.location.href, active).redirectTo;
        try {
          installIndexedDbLossRecovery();
        } catch {
          // The optional sentinel must not block startup.
        }
      },
      () => getActiveSession()?.sessionId ?? sessionId
    );
    setTab(liveTab);
  }, [sessionId]);
  useEffect(() => {
    if (status !== 'live' || !restorePath) return;
    const target = restorePath;
    restorePath = undefined;
    // Wait for the router's new location, not an exact match to the unnormalized path.
    setRestoringFrom(key);
    void navigate(target, { replace: true });
  }, [key, navigate, status]);
  if (!tab || status === 'starting' || restorePath || restoringFrom === key)
    return <MindRoomSplashScreen />;
  return status === 'live' ? children : <PausedTab tab={tab} />;
}
