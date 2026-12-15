import { useLayoutEffect, useState } from 'react';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { Navigate, useHref, useLocation } from 'react-router-dom';
import { useComputerApiUrl } from '../computer/useComputerApiUrl';
import { isBundledApp } from '../lib/nativeShell';
import { KitButton } from '../ui/kit/Button';
import { Page, PageContent } from '../ui/page/Page';
import { SequenceCard } from '../ui/SequenceCard';
import { CONNECTIONS_PATH, ROOT_PATH } from '../routes/paths';
import { isConnectionsAliasPath, isConnectionsHandoff } from '../routes/pathUtils';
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
  const { urls, discovered } = useConnectionsHandoffServers();
  const bare = new URLSearchParams(useLocation().search).size === 0;
  const effectiveServer = useComputerApiUrl();
  const handOff = useConnectionsHandoff();
  const openPortal = useOpenConnectionsPortal();
  const [attempt, setAttempt] = useState<{ url?: string; handOff: typeof handOff }>();
  const [failure, setFailure] = useState<'blocked' | 'unavailable'>();
  // Back from the portal opens Chat, not this route, which could sign in again.
  const returnTo = useHref(ROOT_PATH);

  if (!attempt && urls.length > 0) {
    // A report can name one exact account/operator-trusted origin, never a discovery-only origin.
    // Only a bare legacy link prefers the effective server over the chooser.
    const automatic =
      hints.length === 0
        ? urls.find((url) => urls.length === 1 || (bare && url === effectiveServer))
        : !discovered && hints.length === 1
          ? urls.find((url) => url === hints[0])
          : undefined;
    setAttempt({
      url: automatic && connectionsHandoffSupported(automatic) ? automatic : undefined,
      handOff,
    });
  } else if (attempt?.url && (attempt.handOff !== handOff || !urls.includes(attempt.url))) {
    // A switch or removal cancels this attempt, not permission to sign in somewhere else.
    setAttempt({ handOff });
  }
  const destination =
    attempt?.handOff === handOff && attempt.url && urls.includes(attempt.url)
      ? attempt.url
      : undefined;
  useLayoutEffect(() => {
    if (!destination) return undefined;
    const controller = new AbortController();
    handOff(destination, controller.signal, returnTo).catch(() => {
      if (!controller.signal.aborted) setFailure('unavailable');
    });
    return () => controller.abort();
  }, [handOff, destination, returnTo]);

  if (urls.length === 0) return <ConnectionsSettings />;
  return (
    <SequenceCard variant="SurfaceVariant" direction="Column" gap="200">
      <Text as="h1" size="L400">
        {t('settings.general.connections.sectionTitle')}
      </Text>
      {urls.map((url) => (
        <Box key={url} gap="200" wrap="Wrap" alignItems="Center">
          <KitButton
            aria-label={`${t('settings.general.connections.open')} ${url}`}
            disabled={destination === url && !failure}
            onClick={() => {
              setFailure(undefined);
              if (failure !== 'unavailable' && connectionsHandoffSupported(url))
                setAttempt({ url, handOff });
              else {
                setAttempt({ handOff });
                if (openPortal(url) === 'blocked') setFailure('blocked');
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
