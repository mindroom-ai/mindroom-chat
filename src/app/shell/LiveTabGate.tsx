import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { leavePage } from '../../boot/inviteFragment';
import { installIndexedDbLossRecovery } from '../account/lifecycle/indexedDbLossRecovery';
import { isBundledApp } from '../lib/nativeShell';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveRootRouteRedirect } from '../navigation/routeSessionGuards';
import { Dialog } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { createLiveTab } from './liveTab';

// A live document keeps the lock even off the signed-in routes.
let liveTab: ReturnType<typeof createLiveTab> | undefined;
let restorePath: string | undefined;

const getSnapshot = () => liveTab?.getSnapshot() ?? 'starting';

const subscribe = (listener: () => void) => liveTab?.subscribe(listener) ?? (() => undefined);

export const watchLiveTabWork = (check: () => boolean) => liveTab?.watchWork(check);

export function LiveTabGate({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const { t } = useTranslation();
  const { key } = useLocation();
  const navigate = useNavigate();
  const [restoringFrom, setRestoringFrom] = useState<string>();
  useLayoutEffect(() => {
    liveTab ??= createLiveTab(
      isBundledApp() ? undefined : globalThis.window?.navigator.locks,
      sessionId,
      (previous) => {
        const active = getActiveSession();
        if (active && active.sessionId !== previous)
          restorePath = resolveRootRouteRedirect(window.location.href, active).redirectTo;
        installIndexedDbLossRecovery();
      },
      () => getActiveSession()?.sessionId ?? sessionId
    );
  }, [sessionId]);
  const status = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(
    () => () => {
      // The router's <Navigate> runs in the same effect flush as this cleanup.
      if (getSnapshot() !== 'live') queueMicrotask(leavePage);
    },
    []
  );

  useEffect(() => {
    if (status !== 'live' || !restorePath) return;
    const target = restorePath;
    restorePath = undefined;
    // Wait for the router's new location, not an exact match to the unnormalized path.
    setRestoringFrom(key);
    void navigate(target, { replace: true });
  }, [key, navigate, status]);
  if (status === 'starting' || restorePath || restoringFrom === key)
    return <MindRoomSplashScreen />;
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
