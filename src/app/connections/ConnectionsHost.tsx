import { useOpenConnections } from '../destinations/useOpenConnections';
import { useOpenSettings } from '../navigation/useOpenSettings';
import { Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { IconArrowLeft, IconPlug } from '@tabler/icons-react';
import { Box, Text } from 'folds';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import type { ConnectionsIdentity, ConnectionsWorkspaceProps } from '@mindroom/connections-ui';
import { recoveryDialogAtom } from '../navigation/recoveryDialog';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isRecord } from '../lib/isRecord';
import { lazyPart } from '../lib/lazyPart';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { isBundledApp } from '../lib/nativeShell';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  historyPageOf,
  previousHistoryOrigin,
  useDestinationReturnActive,
  type HistoryPage,
} from '../routes/historyStack';
import { SettingsPages } from '../navigation/settingsPages';
import {
  getConnectionsView,
  getHomePath,
  isConnectionsHandoff,
  isConnectionsPath,
} from '../routes/pathUtils';
import { useTheme } from '../theme/useTheme';
import { KitButton } from '../ui/kit/Button';
import { NativeSelect } from '../ui/kit/NativeSelect';
import { Page } from '../ui/page/Page';
import { PartUnavailable } from '../ui/PartUnavailable';
import { SequenceCard } from '../ui/SequenceCard';
import { createAgentDeviceHost } from './agentDevice';
import { ConnectionsConfigStatus } from './ConnectionsConfigStatus';
import { ConnectionsBrowserFallback } from './ConnectionsSettings';
import { openWorkspaceExternalLink } from './connectionsExternalBrowser';
import type { ConnectionsTransport } from './connectionsTransport';
import { useConnectionsHandoffServers } from './useConnectionsHandoffServers';
import { useConnectionsServerOrigins, useConnectionsTransport } from './useConnectionsTransport';
import * as css from './ConnectionsRoute.css';

const importWorkspace = () =>
  Promise.all([
    import('@mindroom/connections-ui'),
    import('@mindroom/connections-ui/style.css'),
  ]).then(([{ ConnectionsWorkspace: Workspace }]) => ({ default: Workspace }));
let workspaceLoad: ReturnType<typeof importWorkspace> | undefined;
const loadWorkspace = () => (workspaceLoad ??= importWorkspace());

const ConnectionsWorkspace = lazyPart<ConnectionsWorkspaceProps>(
  () =>
    loadWorkspace().catch((cause: unknown) => {
      workspaceLoad = undefined; // Let lazyPart's Retry start a fresh load.
      throw cause;
    }),
  ({ onBack, serverPicker, retryLoad }) => (
    <HostStatus {...{ onBack, serverPicker }}>
      <PartUnavailable retryLoad={retryLoad} />
    </HostStatus>
  )
);

export function ConnectionsHost() {
  const sessionId = useActiveSession()?.sessionId;
  return <SignedInConnections key={sessionId} />;
}

function SignedInConnections() {
  const { t } = useTranslation();
  const { search } = useLocation();
  const routerNavigate = useNavigate();
  const returning = useDestinationReturnActive();
  const openConnection = useOpenConnections();
  const theme = useTheme();
  const openSettings = useOpenSettings();
  const origins = useConnectionsServerOrigins();
  const bundled = isBundledApp();
  const { urls, pending, retry } = useConnectionsHandoffServers(!bundled);
  const choices = bundled ? origins : urls;
  // The first trusted list may arrive after saving a server in Settings. Remember that decision
  // for the visit, so a server disappearing or an ambiguous list shrinking never changes it.
  const [defaultOrigin, setDefaultOrigin] = useState<string | null>();
  const defaults = origins.length > 0 ? origins : choices;
  if (!pending && !retry && defaultOrigin === undefined && defaults.length > 0) {
    setDefaultOrigin(defaults.length === 1 ? (defaults[0] ?? null) : null);
  }
  const params = new URLSearchParams(search);
  const hints = params.getAll('server');
  const requested = hints.length === 0 ? defaultOrigin : hints.length === 1 ? hints[0] : undefined;
  const selected = choices.find((candidate) => candidate === requested);
  // A browser-eligible choice is not necessarily trusted for a Chat transport.
  const origin = origins.find((trusted) => trusted === selected);
  const transport = useConnectionsTransport(origin);
  const view = getConnectionsView(search);
  const agentName = params.get('agent') || undefined;
  // These workspace views call onBack instead of navigating inside Connections.
  const workspaceReturnsToChat = view === 'overview' || (view === 'agents' && !agentName);

  const onBack = () => {
    if (returning) {
      void routerNavigate(-1);
      return;
    }
    const previous = previousHistoryOrigin(({ pathname }) => !isConnectionsPath(pathname));
    if (previous) void routerNavigate(-previous.steps);
    else void routerNavigate(getHomePath(), { replace: true });
  };
  const navigate: ConnectionsWorkspaceProps['navigate'] = (nextView, nextAgent) => {
    if (nextView === view && nextAgent === agentName) return;
    if (view === 'overview') {
      openConnection(nextView, { server: origin, agent: nextAgent });
      return;
    }
    const sameWorkspace = ({ pathname, search: previousSearch }: HistoryPage) => {
      if (!isConnectionsPath(pathname) || isConnectionsHandoff(pathname, previousSearch, bundled))
        return false;
      const servers = new URLSearchParams(previousSearch).getAll('server');
      return servers.length < 2 && (servers[0] ?? defaultOrigin) === origin;
    };
    // Keep detail history only when Back can lead to this server's overview.
    const previous = previousHistoryOrigin(
      (page) => !sameWorkspace(page) || getConnectionsView(page.search) === 'overview'
    );
    const hasOverview = previous && sameWorkspace(historyPageOf(previous.path));
    if (nextView === 'overview' && hasOverview) void routerNavigate(-previous.steps);
    else openConnection(nextView, { server: origin, agent: nextAgent }, !hasOverview);
  };
  const serverPicker =
    choices.length > 1 || (!selected && choices.length !== 0) ? (
      <NativeSelect
        className={css.ServerPicker}
        ariaLabel={t('sharedUi.serverPicker.server')}
        value={selected ?? ''}
        onChange={(event) => {
          const next = choices.find((candidate) => candidate === event.currentTarget.value);
          if (next && next !== selected) {
            // A named agent is scoped to the old origin, so don't carry it to the new backend.
            openConnection(view, { server: next }, true);
          }
        }}
      >
        <option value="" disabled>
          {t('sharedUi.kit.choose')}
        </option>
        {choices.map((candidate) => (
          <option key={candidate} value={candidate}>
            {candidate}
          </option>
        ))}
      </NativeSelect>
    ) : null;
  const serverLabel =
    !serverPicker && selected ? (
      <Text size="T200" className={css.ServerOrigin}>
        {selected}
      </Text>
    ) : null;
  const browserFallback =
    selected && !origin ? (
      <ConnectionsBrowserFallback key={selected} origin={selected} {...{ view, agentName }} />
    ) : null;
  const selectionMessage =
    choices.length === 0
      ? 'mindroomUi.connectionsHost.saveServer'
      : hints.length > 0 || defaultOrigin
        ? 'mindroomUi.connectionsHost.untrustedServer'
        : 'mindroomUi.connectionsHost.chooseServer';

  return (
    <Page>
      <div
        className={css.HostSurface}
        data-theme={theme.kind}
        data-embedded-connections={transport ? '' : undefined}
        data-page-back-owner={workspaceReturnsToChat ? '' : undefined}
      >
        {transport ? (
          <ScopedConnections
            key={transport.scopeKey}
            {...{ transport, view, agentName, navigate, onBack, serverPicker, serverLabel }}
          />
        ) : pending || (origin && !retry) ? (
          <HostLoading
            onBack={onBack}
            serverPicker={serverPicker ?? (browserFallback && serverLabel)}
          >
            {browserFallback}
          </HostLoading>
        ) : (
          <HostStatus onBack={onBack} serverPicker={serverPicker ?? serverLabel}>
            <ConnectionsConfigStatus pending={false} retry={retry}>
              {!selected && <Text size="T300">{t(selectionMessage)}</Text>}
            </ConnectionsConfigStatus>
            {browserFallback}
            {!retry && origins.length === 0 && (
              <KitButton onClick={() => openSettings({ initialSetting: 'computerServerInUse' })}>
                {t('commandPalette.actions.openSettings')}
              </KitButton>
            )}
          </HostStatus>
        )}
      </div>
    </Page>
  );
}

type Failure = 'unsupported' | 'denied' | 'unavailable';

const failureFor = (cause: unknown): Failure => {
  const status = cause instanceof MindroomServerError ? cause.status : 0;
  if (status === 404 || status === 405) return 'unsupported';
  if (status === 401 || status === 403) return 'denied';
  return 'unavailable';
};

async function readIdentity(response: Response, userId: string): Promise<ConnectionsIdentity> {
  if (!response.ok)
    throw new MindroomServerError('Connections identity request failed.', response.status);
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.matrix_user_id !== 'string' || !body.matrix_user_id.trim()) {
    throw new Error('Invalid Connections identity response');
  }
  if (body.matrix_user_id !== userId) {
    throw new MindroomServerError('Connections identity did not match the Chat account.', 401);
  }
  if (
    typeof body.display_name !== 'string' ||
    (typeof body.email !== 'string' && body.email !== null) ||
    typeof body.egress_enabled !== 'boolean' ||
    typeof body.contacts_enabled !== 'boolean'
  ) {
    throw new Error('Invalid Connections identity response');
  }
  return {
    matrix_user_id: userId,
    display_name: body.display_name,
    email: body.email,
    egress_enabled: body.egress_enabled,
    contacts_enabled: body.contacts_enabled,
    // Dashboard authorization is outside the Chat workspace, even when the portal offers it.
    is_administrator: false,
    dashboard_url: '',
  };
}

type ScopedProps = Pick<
  ConnectionsWorkspaceProps,
  'view' | 'agentName' | 'navigate' | 'onBack' | 'serverPicker'
> & {
  transport: ConnectionsTransport;
  serverLabel: ReactNode;
};

function ScopedConnections({ transport, serverPicker, serverLabel, ...props }: ScopedProps) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const mx = useMatrixClient();
  const openRecovery = useSetAtom(recoveryDialogAtom);
  const openSettings = useOpenSettings();
  const agentDevice = useMemo(
    () =>
      createAgentDeviceHost(
        mx,
        () => openRecovery('unlock'),
        t,
        () => openSettings({ initialPage: SettingsPages.PrivacyPage })
      ),
    [mx, openRecovery, openSettings, t]
  );
  const [state, setState] = useState<{ identity: ConnectionsIdentity } | { failure: Failure }>();
  const [attempt, setAttempt] = useState(0);
  const [browserFailed, setBrowserFailed] = useState(false);
  useEffect(() => {
    // Start the assets with identity, but let lazyPart handle any failure once identity is valid.
    void loadWorkspace().catch(() => undefined);
    const controller = new AbortController();
    const { signal } = controller;
    void transport
      .request('/api/connections/me', { signal }, (response) =>
        readIdentity(response, transport.userId)
      )
      .then((identity) => {
        if (!signal.aborted) setState({ identity });
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) setState({ failure: failureFor(cause) });
      });
    return () => controller.abort();
  }, [transport, attempt]);

  const loading = <HostLoading onBack={props.onBack} serverPicker={serverPicker} />;
  const statusProps = { onBack: props.onBack, serverPicker: serverPicker ?? serverLabel };
  if (!state) return loading;
  const { view, agentName } = props;
  const browserFallback = (
    <ConnectionsBrowserFallback origin={transport.origin} view={view} agentName={agentName} />
  );
  if ('failure' in state) {
    const { failure } = state;
    return (
      <HostStatus {...statusProps}>
        <Text as="p" size="T300" role="alert">
          {t(`mindroomUi.connectionsHost.${failure}`)}
        </Text>
        <Box gap="200" wrap="Wrap" alignItems="Center">
          <KitButton
            onClick={() => {
              setState(undefined);
              setAttempt((value) => value + 1);
            }}
          >
            {t('mindroomUi.usage.retry')}
          </KitButton>
          {failure !== 'denied' && browserFallback}
        </Box>
      </HostStatus>
    );
  }
  return (
    <Suspense fallback={loading}>
      {browserFailed && (
        <Text size="T200" role="alert">
          {t('mindroomUi.connectionsHost.browserFailed')}
        </Text>
      )}
      <ConnectionsWorkspace
        {...props}
        serverPicker={statusProps.serverPicker}
        backendOrigin={transport.origin}
        request={transport.request}
        agentDevice={agentDevice}
        matrixAccount={{
          locale,
          text: {
            title: t('mindroomUi.matrixAccount.title'),
            accountTitle: t('mindroomUi.matrixAccount.accountTitle'),
            description: t('mindroomUi.matrixAccount.description'),
            unavailable: t('mindroomUi.matrixAccount.unavailable'),
            checkFailed: t('mindroomUi.matrixAccount.checkFailed'),
            updateFailed: t('mindroomUi.matrixAccount.updateFailed'),
            connect: t('featureUi.watch.connect'),
            reconnect: t('mindroomUi.matrixAccount.reconnect'),
            expired: t('mindroomUi.matrixAccount.expired'),
            disconnect: t('featureUi.watch.disconnect'),
            disconnectTitle: t('mindroomUi.matrixAccount.disconnectTitle'),
            disconnectDescription: t('mindroomUi.matrixAccount.disconnectDescription'),
            retry: t('mindroomUi.usage.retry'),
            close: t('featureUi.desktopAccess.actions.close'),
            expires: t('mindroomUi.matrixAccount.expires'),
            deviceCode: {
              instructions: t('mindroomUi.matrixAccount.instructions'),
              copy: t('messageCodeBlock.copy'),
              copied: t('messageCodeBlock.copied'),
              copyFailed: t('mindroomUi.matrixAccount.copyFailed'),
              open: t('mindroomUi.matrixAccount.open'),
              unavailableLink: t('mindroomUi.matrixAccount.unavailableLink'),
              waiting: t('mindroomUi.matrixAccount.waiting'),
              cancel: t('sharedUi.kit.cancel'),
            },
          },
        }}
        identity={state.identity}
        browserAction={browserFallback}
        onExternalLink={(event, url) => {
          setBrowserFailed(false);
          openWorkspaceExternalLink(event, url, () => setBrowserFailed(true));
        }}
      />
    </Suspense>
  );
}

type HostChromeProps = Pick<ScopedProps, 'onBack' | 'serverPicker'> & { children?: ReactNode };

function HostStatus({ onBack, serverPicker, children }: HostChromeProps) {
  const { t } = useTranslation();
  return (
    <div className={css.HostStatus}>
      <KitButton fill="None" onClick={onBack} data-page-back-owner="">
        {t('mindroomUi.local-mindroom.connect.backToChat')}
      </KitButton>
      <SequenceCard
        className={css.StatusCard}
        variant="SurfaceVariant"
        direction="Column"
        gap="300"
      >
        <Text as="h1" size="H3">
          {t('settings.general.connections.sectionTitle')}
        </Text>
        {serverPicker}
        {children}
      </SequenceCard>
    </div>
  );
}

function HostLoading({ onBack, serverPicker, children }: HostChromeProps) {
  const { t } = useTranslation();
  return (
    <div className={css.Opening}>
      <Box gap="300" wrap="Wrap" alignItems="Center">
        <KitButton
          className={css.OpeningBack}
          fill="None"
          onClick={onBack}
          data-page-back-owner=""
          before={<IconArrowLeft size={16} aria-hidden data-directional="" />}
        >
          {t('mindroomUi.local-mindroom.connect.backToChat')}
        </KitButton>
        {serverPicker}
        {children}
      </Box>
      <div className={css.OpeningStatus} role="status">
        <IconPlug className={css.OpeningIcon} size="1.625rem" stroke={1.5} aria-hidden />
        <Text size="T300">{t('mindroomUi.connectionsHost.loading')}</Text>
        <span className={css.OpeningProgress} aria-hidden />
      </div>
    </div>
  );
}
