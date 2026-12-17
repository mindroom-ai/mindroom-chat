import { useLayoutEffect, useState } from 'react';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { Navigate, useHref, useLocation } from 'react-router-dom';
import { isBundledApp } from '../lib/nativeShell';
import { KitButton } from '../ui/kit/Button';
import { Page, PageContent } from '../ui/page/Page';
import { SequenceCard } from '../ui/SequenceCard';
import { CONNECTIONS_PATH, ROOT_PATH } from '../routes/paths';
import { isConnectionsAliasPath, isConnectionsHandoff } from '../routes/pathUtils';
import { ConnectionsConfigStatus } from './ConnectionsConfigStatus';
import { ConnectionsHost } from './ConnectionsHost';
import { ConnectionsSettings } from './ConnectionsSettings';
import { connectionsHandoffSupported } from './openConnections';
import { useConnectionsHandoffServers } from './useConnectionsHandoffServers';
import { useConnectionsHandoff, useOpenConnectionsPortal } from './useOpenConnectionsPortal';

export function ConnectionsPage() {
  const { hash, key, pathname, search } = useLocation();
  if (isConnectionsHandoff(pathname, search, isBundledApp())) {
    return (
      <Page>
        <PageContent data-connections-browser="">
          <BrowserHandoff key={key} hints={new URLSearchParams(search).getAll('server')} />
        </PageContent>
      </Page>
    );
  }
  return isConnectionsAliasPath(pathname) ? (
    <Navigate to={{ pathname: CONNECTIONS_PATH, search, hash }} replace />
  ) : (
    <ConnectionsHost />
  );
}

function BrowserHandoff({ hints }: { hints: string[] }) {
  const { t } = useTranslation();
  const { urls, discovered, effective, pending, retry } = useConnectionsHandoffServers();
  const hint = hints.length === 1 ? hints[0] : undefined;
  const choices = hint === undefined ? urls : urls.filter((url) => url === hint);
  const bare = new URLSearchParams(useLocation().search).size === 0;
  const handOff = useConnectionsHandoff();
  const openPortal = useOpenConnectionsPortal('handoff');
  const [attempt, setAttempt] = useState<{ url?: string; handOff: typeof handOff }>();
  const [failure, setFailure] = useState<'blocked' | 'unavailable'>();
  // Back from the portal opens Chat, not this route, which could sign in again.
  const returnTo = useHref(ROOT_PATH);

  const currentAttempt =
    attempt?.url && attempt.handOff === handOff && choices.includes(attempt.url)
      ? attempt
      : undefined;
  if (!attempt && !pending && !retry && choices.length > 0) {
    // Only auto-select a hinted server if account or operator trust covers it.
    // Only a bare legacy link prefers the effective server over the chooser.
    const automatic =
      hints.length === 0
        ? urls.find((url) => urls.length === 1 || (bare && url === effective))
        : !discovered && hint !== undefined
          ? choices[0]
          : undefined;
    setAttempt({
      url: automatic && connectionsHandoffSupported(automatic) ? automatic : undefined,
      handOff,
    });
  } else if (attempt?.url && !currentAttempt) {
    // A switch or removal cancels this attempt, not permission to sign in somewhere else.
    setAttempt({ handOff });
  }
  useLayoutEffect(() => {
    if (!currentAttempt?.url) return undefined;
    const controller = new AbortController();
    currentAttempt.handOff(currentAttempt.url, controller.signal, returnTo).catch(() => {
      if (!controller.signal.aborted) setFailure('unavailable');
    });
    return () => controller.abort();
  }, [currentAttempt, returnTo]);

  if (hint === undefined && choices.length === 0) return <ConnectionsSettings />;
  return (
    <SequenceCard variant="SurfaceVariant" direction="Column" gap="200">
      <Text as="h1" size="L400">
        {t('settings.general.connections.sectionTitle')}
      </Text>
      <ConnectionsConfigStatus {...{ pending, retry }}>
        {choices.length === 0 && (
          <Text size="T200" role="note">
            {t('settings.general.connections.noBackend')}
          </Text>
        )}
      </ConnectionsConfigStatus>
      {choices.map((url) => (
        <Box key={url} gap="200" wrap="Wrap" alignItems="Center">
          <KitButton
            aria-label={`${t('settings.general.connections.open')} ${url}`}
            disabled={currentAttempt?.url === url && !failure}
            onClick={() => {
              setFailure(undefined);
              const tryForm = hint !== undefined || failure !== 'unavailable';
              if (tryForm && connectionsHandoffSupported(url)) setAttempt({ url, handOff });
              else {
                setAttempt({ handOff });
                const result = openPortal(url);
                if (result !== 'opened') setFailure(result);
              }
            }}
          >
            {t('settings.general.connections.open')}
          </KitButton>
          <Text size="T200">{url}</Text>
        </Box>
      ))}
      {failure && (
        <Text size="T200" role="alert">
          {t(
            failure === 'blocked'
              ? 'settings.general.connections.blocked'
              : 'mindroomUi.connectionsHost.unavailable'
          )}
        </Text>
      )}
    </SequenceCard>
  );
}
