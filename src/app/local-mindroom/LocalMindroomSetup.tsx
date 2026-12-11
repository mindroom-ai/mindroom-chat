import { useEffect, useState } from 'react';
import { Icons } from 'folds';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { WelcomeNotice } from '../account/onboarding/WelcomeNotice';
import { useClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { allInvitesAtom } from '../matrix/state/inviteList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { settingsModalAtom } from '../navigation/settingsModal';
import { getLocalMindroomConnections } from './api';
import {
  isConnectionRevoked,
  onLocalMindroomConnectionsChanged,
  resolveProvisioningRequest,
} from './provisioning';
import { LOCAL_MINDROOM_SETTINGS_PAGE } from './settingsPage';
import { useShowLocalMindroom } from './useShowLocalMindroom';

type AccountSetupProps = { userId: string; provisioningBaseUrl?: string };

function AccountSetup({ userId, provisioningBaseUrl }: AccountSetupProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const setSettingsModal = useSetAtom(settingsModalAtom);
  const [show, setShow] = useState(false);

  useEffect(() => {
    let pending: AbortController | undefined;
    const refresh = async () => {
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const { access_token: openIdToken } = await mx.getOpenIdToken();
        if (signal.aborted) return;
        const { connections } = await getLocalMindroomConnections(
          openIdToken,
          provisioningBaseUrl,
          undefined,
          signal
        );
        if (!signal.aborted) setShow(connections.every(isConnectionRevoked));
      } catch {
        // Plain Matrix servers need not offer provisioning.
        if (!signal.aborted) setShow(false);
      }
    };
    const unsubscribe = onLocalMindroomConnectionsChanged((changedUserId) => {
      if (changedUserId === undefined || changedUserId === userId) void refresh();
    });
    void refresh();
    return () => {
      unsubscribe();
      pending?.abort();
    };
  }, [mx, provisioningBaseUrl, userId]);

  if (!show) return null;
  return (
    <WelcomeNotice
      icon={Icons.Server}
      action={t('home.localMindroom.action')}
      onAction={() => setSettingsModal({ initialPage: LOCAL_MINDROOM_SETTINGS_PAGE })}
      text={t('home.localMindroom.text')}
    />
  );
}

export function LocalMindroomSetup({ hasAgents }: { hasAgents: boolean }) {
  const mx = useMatrixClient();
  const { sidebar } = useClientConfig();
  const offered = useShowLocalMindroom();
  const synced = useServerSyncApplied(mx);
  const hasRooms = useAtomValue(allRoomsAtom).length !== 0;
  const hasInvites = useAtomValue(allInvitesAtom).length !== 0;
  if (!offered || !synced || hasAgents || hasRooms || hasInvites) return null;

  const userId = mx.getSafeUserId();
  const { provisioningBaseUrl } = resolveProvisioningRequest({
    sessionHomeserverUrl: mx.getHomeserverUrl(),
    provisioningOverrideUrl: sidebar?.mindRoomProvisioningUrl,
  });
  return <AccountSetup key={userId} userId={userId} provisioningBaseUrl={provisioningBaseUrl} />;
}
