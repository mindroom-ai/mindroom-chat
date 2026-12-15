import { useLayoutEffect, useState } from 'react';
import { Box, Button, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useHref, useLocation } from 'react-router-dom';
import { isBundledApp } from '../lib/nativeShell';
import { Page, PageContent } from '../ui/page/Page';
import { SequenceCard } from '../ui/SequenceCard';
import { ROOT_PATH } from '../routes/paths';
import { isConnectionsHandoff } from '../routes/pathUtils';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { ConnectionsHost } from './ConnectionsHost';
import { ConnectionsSettings } from './ConnectionsSettings';
import { connectionsHandoffSupported } from './openConnections';
import { useConnectionsHandoff, useOpenConnectionsPortal } from './useOpenConnectionsPortal';

export function ConnectionsPage() {
  const { key, search } = useLocation();
  if (!isConnectionsHandoff(search, isBundledApp())) return <ConnectionsHost />;
  return (
    <Page>
      <PageContent data-connections-browser="">
        <BrowserHandoff key={key} hasServerHint={new URLSearchParams(search).has('server')} />
      </PageContent>
    </Page>
  );
}

function BrowserHandoff({ hasServerHint }: { hasServerHint: boolean }) {
  const { t } = useTranslation();
  const { urls, discovered } = useComputerApiUrls();
  const handOff = useConnectionsHandoff(discovered);
  const openPortal = useOpenConnectionsPortal(discovered);
  const [blocked, setBlocked] = useState(false);
  const [choice, setChoice] = useState<{ url: string; handOff: typeof handOff }>();
  const [failed, setFailed] = useState(false);
  const [offeredChoice, setOfferedChoice] = useState(false);
  // Back from the portal opens Chat, not this route, which could sign in again.
  const returnTo = useHref(ROOT_PATH);
  // A URL-supplied hint never chooses the destination. Use only the current server list.
  const requiresChoice = hasServerHint || urls.length > 1 || offeredChoice;
  const canPost = urls.filter((url) => connectionsHandoffSupported(url));
  const selected =
    choice?.handOff === handOff && canPost.includes(choice.url) ? choice.url : undefined;
  const destination = selected ?? (requiresChoice ? undefined : canPost[0]);

  useLayoutEffect(() => {
    if (requiresChoice) setOfferedChoice(true);
  }, [requiresChoice]);

  useLayoutEffect(() => {
    if (!destination) return undefined;
    const controller = new AbortController();
    handOff(destination, controller.signal, returnTo).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [handOff, destination, returnTo]);

  return requiresChoice && urls.length > 0 && !failed ? (
    <SequenceCard variant="SurfaceVariant" direction="Column" gap="200">
      <Text as="h1" size="L400">
        {t('settings.general.connections.sectionTitle')}
      </Text>
      {urls.map((url) => (
        <Box key={url} gap="200" wrap="Wrap" alignItems="Center">
          <Button
            size="300"
            variant="Primary"
            fill="Soft"
            outlined
            radii="300"
            aria-label={`${t('settings.general.connections.open')} ${url}`}
            onClick={() => {
              if (connectionsHandoffSupported(url)) setChoice({ url, handOff });
              else setBlocked(openPortal(url) === 'blocked');
            }}
          >
            <Text size="B300">{t('settings.general.connections.open')}</Text>
          </Button>
          <Text size="T200">{url}</Text>
        </Box>
      ))}
      {blocked && (
        <Text size="T200" role="alert">
          {t('settings.general.connections.blocked')}
        </Text>
      )}
    </SequenceCard>
  ) : (
    <ConnectionsSettings />
  );
}
