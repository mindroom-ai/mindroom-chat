import { useState } from 'react';
import { openConnectionsSystemBrowser } from './connectionsExternalBrowser';
import { externalOpenProps, isBundledApp, isCapacitorApp } from '../lib/nativeShell';
import { KitButton } from '../ui/kit/Button';
import { Box, Button, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { SequenceCard } from '../ui/SequenceCard';
import { SettingTile } from '../ui/SettingTile';
import { ConnectionsConfigStatus } from './ConnectionsConfigStatus';
import { useConnectionsHandoffServers } from './useConnectionsHandoffServers';
import type { ConnectionsView } from '../routes/pathUtils';
import { useOpenConnectionsPortal } from './useOpenConnectionsPortal';

/** Tile for opening the MindRoom Connections portal on the active server(s). */
function ConnectedAccountsTile() {
  const { t } = useTranslation();
  const {
    urls: backendUrls,
    discovered,
    pending,
    retry,
  } = useConnectionsHandoffServers(true, 'personal');
  const openPortal = useOpenConnectionsPortal();
  const [failure, setFailure] = useState<'blocked' | 'unavailable'>();

  // The window must open inside the click itself, so nothing here awaits before the call.
  const open = (backendUrl: string) => {
    const result = openPortal(backendUrl);
    setFailure(result === 'opened' ? undefined : result);
  };

  return (
    <SettingTile
      focusId="connectedAccounts"
      title={t('settings.general.connections.title')}
      description={t('settings.general.connections.description')}
    >
      <Box direction="Column" gap="200">
        {/* A found server is named, so the user sees where the portal opens before signing in there. */}
        {(backendUrls.length > 0 ? backendUrls : [undefined]).map((backendUrl) => (
          <Box key={backendUrl ?? 'none'} gap="200" wrap="Wrap" alignItems="Center">
            <Button
              size="300"
              variant="Primary"
              fill="Soft"
              outlined
              radii="300"
              disabled={!backendUrl}
              aria-label={
                backendUrl && discovered
                  ? `${t('settings.general.connections.open')} ${backendUrl}`
                  : undefined
              }
              onClick={() => backendUrl && open(backendUrl)}
            >
              <Text size="B300">{t('settings.general.connections.open')}</Text>
            </Button>
            {backendUrl && discovered && <Text size="T200">{backendUrl}</Text>}
          </Box>
        ))}
        <ConnectionsConfigStatus {...{ pending, retry }}>
          {backendUrls.length === 0 && (
            <Text size="T200" role="note">
              {t('settings.general.connections.noBackend')}
            </Text>
          )}
        </ConnectionsConfigStatus>
        {failure && (
          <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
            {t(
              failure === 'blocked'
                ? 'settings.general.connections.blocked'
                : 'mindroomUi.connectionsHost.unavailable'
            )}
          </Text>
        )}
      </Box>
    </SettingTile>
  );
}

export function ConnectionsSettings() {
  const { t } = useTranslation();

  // The native shells have no pop-up window to hand a token to.
  if (isBundledApp()) return null;

  return (
    <Box direction="Column" gap="100">
      <Text size="L400" data-settings-heading="">
        {t('settings.general.connections.sectionTitle')}
      </Text>
      <SequenceCard variant="SurfaceVariant" direction="Column" gap="400">
        <ConnectedAccountsTile />
      </SequenceCard>
    </Box>
  );
}

const legacyPortalPaths: Partial<Record<ConnectionsView, string>> = {
  models: '/connections/#model-accounts',
  keys: '/connections/egress',
  contacts: '/connections/contacts',
};

/** Manual fallback for the selected eligible origin, never an automatic handoff. */
export function ConnectionsBrowserFallback(props: {
  origin: string;
  view: ConnectionsView;
  agentName?: string;
}) {
  const { origin, view, agentName } = props;
  const { t } = useTranslation();
  const openPortal = useOpenConnectionsPortal('handoff');
  const [failure, setFailure] = useState<'blocked' | 'unavailable' | 'browserFailed'>();
  const agentFragment =
    view === 'keys' && agentName && /^[a-zA-Z0-9_]+$/.test(agentName)
      ? `#egress-agent-${agentName}`
      : '';
  const portalPath = `${legacyPortalPaths[view] ?? '/connections/'}${agentFragment}`;
  const url = new URL(portalPath, origin).href;
  const open = () => {
    setFailure(undefined);
    if (isCapacitorApp()) {
      void openConnectionsSystemBrowser(url).catch(() => setFailure('browserFailed'));
    } else if (!isBundledApp()) {
      const result = openPortal(origin, { portalPath });
      if (result !== 'opened') setFailure(result);
    }
  };
  return (
    <>
      <KitButton {...externalOpenProps(url)} onClick={open}>
        {t('sharedUi.userChips.openInBrowser')}
      </KitButton>
      {failure && (
        <Text size="T200" role="alert">
          {t(
            failure === 'blocked'
              ? 'settings.general.connections.blocked'
              : `mindroomUi.connectionsHost.${failure}`
          )}
        </Text>
      )}
    </>
  );
}
