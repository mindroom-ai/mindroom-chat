import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Box, Spinner, Text } from 'folds';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import type { ConnectionsIdentity, ConnectionsWorkspaceProps } from '@mindroom/connections-ui';
import { isRecord } from '../lib/isRecord';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { isBundledApp } from '../lib/nativeShell';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { historyPageOf, previousHistoryOrigin, type HistoryPage } from '../routes/historyStack';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import {
  getConnectionsPath,
  getConnectionsView,
  getHomePath,
  isConnectionsHandoff,
  isConnectionsPath,
} from '../routes/pathUtils';
import { useTheme } from '../theme/useTheme';
import { KitButton } from '../ui/kit/Button';
import { NativeSelect } from '../ui/kit/NativeSelect';
import { Page } from '../ui/page/Page';
import { SequenceCard } from '../ui/SequenceCard';
import { ConnectionsBrowserFallback } from './ConnectionsSettings';
import { openWorkspaceExternalLink } from './connectionsExternalBrowser';
import type { ConnectionsTransport } from './connectionsTransport';
import { useConnectionsHandoffServers } from './useConnectionsHandoffServers';
import { useConnectionsServerOrigins, useConnectionsTransport } from './useConnectionsTransport';
import * as css from './ConnectionsRoute.css';

const ConnectionsWorkspace = lazy(async () => {
  const { ConnectionsWorkspace: Workspace } = await import('@mindroom/connections-ui');
  await import('@mindroom/connections-ui/style.css');
  return { default: Workspace };
});

export function ConnectionsHost() {
  const sessionId = useActiveSession()?.sessionId;
  return <SignedInConnections key={sessionId} />;
}

function SignedInConnections() {
  const { t } = useTranslation();
  const { search } = useLocation();
  const routerNavigate = useNavigate();
  const theme = useTheme();
  const openSettings = useSetAtom(settingsModalAtom);
  const origins = useConnectionsServerOrigins();
  const bundled = isBundledApp();
  const { urls, discovered } = useConnectionsHandoffServers(!bundled);
  const choices = bundled ? origins : urls;
  // The first trusted list may arrive after saving a server in Settings. Remember that decision
  // for the visit, so a server disappearing or an ambiguous list shrinking never changes it.
  const [defaultOrigin, setDefaultOrigin] = useState<string | null>();
  if (defaultOrigin === undefined && origins.length > 0) {
    setDefaultOrigin(origins.length === 1 ? (origins[0] ?? null) : null);
  }
  const params = new URLSearchParams(search);
  const hints = params.getAll('server');
  const defaultServer =
    defaultOrigin === undefined && choices.length === 1 ? choices[0] : defaultOrigin;
  const requested = hints.length === 0 ? defaultServer : hints.length === 1 ? hints[0] : undefined;
  const selected = choices.find((candidate) => candidate === requested);
  // A browser-eligible choice is not necessarily trusted for a Chat transport.
  const origin = origins.find((trusted) => trusted === selected);
  const transport = useConnectionsTransport(origin);
  const view = getConnectionsView(search);
  const agentName = params.get('agent') || undefined;

  const onBack = () => {
    const previous = previousHistoryOrigin(({ pathname }) => !isConnectionsPath(pathname));
    if (previous) void routerNavigate(-previous.steps);
    else void routerNavigate(getHomePath(), { replace: true });
  };
  const navigate: ConnectionsWorkspaceProps['navigate'] = (nextView, nextAgent) => {
    if (nextView === view && nextAgent === agentName) return;
    const path = getConnectionsPath(nextView, { server: origin, agent: nextAgent });
    if (nextView === 'overview' && view !== 'overview') {
      const sameWorkspace = ({ pathname, search: previousSearch }: HistoryPage) => {
        const servers = new URLSearchParams(previousSearch).getAll('server');
        const server =
          servers.length === 0 ? defaultOrigin : servers.length === 1 ? servers[0] : null;
        return (
          server === origin &&
          isConnectionsPath(pathname) &&
          !isConnectionsHandoff(pathname, previousSearch, bundled)
        );
      };
      // Skip details in this workspace only. A different server or page ends this visit.
      const previous = previousHistoryOrigin(
        (page) => !sameWorkspace(page) || getConnectionsView(page.search) === 'overview'
      );
      if (previous && sameWorkspace(historyPageOf(previous.path)))
        void routerNavigate(-previous.steps);
      else void routerNavigate(path, { replace: true });
      return;
    }
    void routerNavigate(path);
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
            void routerNavigate(getConnectionsPath(view, { server: next }), { replace: true });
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
    ) : selected ? (
      <Text size="T200" className={css.ServerOrigin}>
        {selected}
      </Text>
    ) : null;
  const selectionMessage =
    choices.length === 0
      ? 'mindroomUi.connectionsHost.saveServer'
      : hints.length > 0 || defaultOrigin
        ? 'mindroomUi.connectionsHost.untrustedServer'
        : 'mindroomUi.connectionsHost.chooseServer';

  return (
    <Page>
      <div className={css.HostSurface} data-theme={theme.kind}>
        {transport ? (
          <ScopedConnections
            key={transport.scopeKey}
            {...{ transport, view, agentName, navigate, onBack, serverPicker }}
          />
        ) : (
          <HostStatus {...{ onBack, serverPicker }}>
            {origin && <LoadingConnections />}
            {!selected && <Text size="T300">{t(selectionMessage)}</Text>}
            {selected && !origin && (
              <ConnectionsBrowserFallback
                key={selected}
                origin={selected}
                {...{ view, agentName, discovered }}
              />
            )}
            {origins.length === 0 && (
              <KitButton
                onClick={() =>
                  openSettings({
                    initialPage: SettingsPages.MindroomPage,
                    initialSetting: 'computerServerInUse',
                  })
                }
              >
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
  if (!isRecord(body) || body.matrix_user_id !== userId) {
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
};

function ScopedConnections({ transport, ...props }: ScopedProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<{ identity: ConnectionsIdentity } | { failure: Failure }>();
  const [attempt, setAttempt] = useState(0);
  const [browserFailed, setBrowserFailed] = useState(false);
  useEffect(() => {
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

  const loading = (
    <HostStatus {...props}>
      <LoadingConnections />
    </HostStatus>
  );
  if (!state) return loading;
  const { view, agentName } = props;
  const browserFallback = (
    <ConnectionsBrowserFallback origin={transport.origin} view={view} agentName={agentName} />
  );
  if ('failure' in state) {
    const { failure } = state;
    return (
      <HostStatus {...props}>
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
        backendOrigin={transport.origin}
        request={transport.request}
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

function HostStatus({
  onBack,
  serverPicker,
  children,
}: Pick<ScopedProps, 'onBack' | 'serverPicker'> & { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className={css.HostStatus}>
      <KitButton fill="None" onClick={onBack}>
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

function LoadingConnections() {
  const { t } = useTranslation();
  return (
    <Box gap="200" alignItems="Center" role="status">
      <Spinner size="100" variant="Secondary" />
      <Text size="T300">{t('mindroomUi.connectionsHost.loading')}</Text>
    </Box>
  );
}
