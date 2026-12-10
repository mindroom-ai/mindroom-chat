import { useEffect, useId, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Text } from 'folds';
import { useAtomValue } from 'jotai';
import { Trans, useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { useClientConfig } from '../config/useClientConfig';
import { copyToClipboard } from '../lib/dom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { allRoomsAtom } from '../matrix/state/roomList';
import { welcomeSetupDismissedStorageKey } from '../preferences/accountStorageKeys';
import { getConnectPath, getHomeCreatePath, getHomeJoinPath } from '../routes/pathUtils';
import { getLocalMindroomConnections } from './api';
import { PairCodeForm } from './PairCodeForm';
import {
  isConnectionRevoked,
  onLocalMindroomConnectionsChanged,
  resolveProvisioningRequest,
} from './provisioning';
import { useShowLocalMindroom } from './useShowLocalMindroom';
import * as css from './LocalMindroomSetup.css';

const RUN_COMMAND = 'uvx mindroom run';
const strings = 'sharedUi.welcomePage.localMindroomSetup';

// Keep dismissal for this login even across navigation when storage is unavailable.
const sessionDismissals = new WeakSet<ReturnType<typeof useMatrixClient>>();

const readDismissal = (key: string): boolean => {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};

function SetupCard({ onDismiss }: { onDismiss: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const headingId = useId();
  const pairCodeInputId = useId();
  const [copied, setCopied] = useState<boolean>();
  const copy = () => {
    setCopied(undefined);
    void copyToClipboard(RUN_COMMAND).then(setCopied);
  };

  return (
    <Box className={css.Wrapper} direction="Column" gap="300">
      <Box
        role="region"
        aria-labelledby={headingId}
        className={css.Card}
        direction="Column"
        gap="400"
      >
        <Box alignItems="Start" gap="300">
          <div className={css.Badge} aria-hidden="true">
            <Icon size="200" src={Icons.Server} />
          </div>
          <Box grow="Yes" direction="Column" gap="100">
            <Text id={headingId} as="h2" size="H5">
              {t(`${strings}.title`)}
            </Text>
            <Text size="T200" className={css.Subtitle}>
              {t(`${strings}.subtitle`)}
            </Text>
          </Box>
          <IconButton
            type="button"
            size="300"
            radii="300"
            variant="SurfaceVariant"
            fill="None"
            aria-label={t(`${strings}.dismiss`)}
            onClick={onDismiss}
          >
            <Icon size="100" src={Icons.Cross} />
          </IconButton>
        </Box>
        <Box direction="Column" gap="200">
          <Text size="L400">{t(`${strings}.runStep`)}</Text>
          <Box direction="Column">
            <Box
              className={css.CommandBar}
              alignItems="Center"
              justifyContent="SpaceBetween"
              gap="200"
            >
              <Text as="code" size="T200" dir="ltr" className={`selectable ${css.Command}`}>
                {RUN_COMMAND}
              </Text>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="None"
                onClick={copy}
              >
                <Text size="B300">{t(`${strings}.copy`)}</Text>
              </Button>
            </Box>
            <Text as="span" size="T200" aria-live="polite" className={css.CopyStatus}>
              {copied === undefined
                ? ''
                : t(copied ? `${strings}.copied` : `${strings}.copyFailed`)}
            </Text>
          </Box>
        </Box>
        <div className={css.Divider} />
        <Box direction="Column" gap="200">
          <Text as="label" htmlFor={pairCodeInputId} size="L400">
            {t(`${strings}.pairStep`)}
          </Text>
          <PairCodeForm
            inputId={pairCodeInputId}
            onSubmit={(code) => void navigate(getConnectPath(code))}
          />
        </Box>
      </Box>
      <Text size="T200" align="Center" className={css.MatrixFallback}>
        <Trans
          i18nKey={`${strings}.matrixFallback`}
          components={{
            create: <Link to={getHomeCreatePath()} className={css.Link} />,
            join: <Link to={getHomeJoinPath()} className={css.Link} />,
          }}
        />
      </Text>
    </Box>
  );
}

type AccountSetupProps = { userId: string; provisioningBaseUrl?: string };

function AccountSetup({ userId, provisioningBaseUrl }: AccountSetupProps) {
  const mx = useMatrixClient();
  const storageKey = welcomeSetupDismissedStorageKey(userId);
  const [dismissed, setDismissed] = useState(
    () => sessionDismissals.has(mx) || readDismissal(storageKey)
  );
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (dismissed) return undefined;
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
  }, [dismissed, mx, provisioningBaseUrl, userId]);

  if (dismissed || !show) return null;
  return (
    <SetupCard
      onDismiss={() => {
        setDismissed(true);
        try {
          localStorage.setItem(storageKey, '1');
        } catch {
          sessionDismissals.add(mx);
        }
      }}
    />
  );
}

export function LocalMindroomSetup({ hasAgents }: { hasAgents: boolean }) {
  const mx = useMatrixClient();
  const { sidebar } = useClientConfig();
  const offered = useShowLocalMindroom();
  const joinedRooms = useAtomValue(allRoomsAtom);
  // An empty cached room list can be missing rooms joined on another device.
  const synced = useServerSyncApplied(mx);
  if (!offered || !synced || hasAgents || joinedRooms.length !== 0) return null;

  const userId = mx.getSafeUserId();
  const { provisioningBaseUrl } = resolveProvisioningRequest({
    sessionHomeserverUrl: mx.getHomeserverUrl(),
    provisioningOverrideUrl: sidebar?.mindRoomProvisioningUrl,
  });
  return <AccountSetup key={userId} userId={userId} provisioningBaseUrl={provisioningBaseUrl} />;
}
