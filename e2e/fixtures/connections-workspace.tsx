import type {
  AgentDeviceHost,
  ConnectionsView,
  ConnectionsWorkspaceProps,
  MatrixAccountStatus,
} from '@mindroom/connections-ui';
import { color, configClass, varsClass } from 'folds';
import { lazy, Suspense, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import { darkTheme, lightTheme } from '../../src/app/theme/colors.css';

const Workspace = lazy(async () => {
  const { ConnectionsWorkspace } = await import('@mindroom/connections-ui');
  await import('@mindroom/connections-ui/style.css');
  return { default: ConnectionsWorkspace };
});

const gateway = 'https://gateway.example.test';
const services = [
  { provider: 'notes', name: 'Example Notes', tool: 'Find notes', shared: false },
  { provider: 'calendar', name: 'Example Calendar', tool: 'Find events', shared: true },
];
const params = new URLSearchParams(window.location.search);
const dark = params.has('dark');
const rooms = params.get('rooms');
const matrix = params.get('matrix');
const matrixPath = '/api/connections/matrix-account';
const matrixPendingPath = `${matrixPath}/pending`;
const matrixId = '@river:willow.example';
const disconnected: MatrixAccountStatus = {
  available: true,
  reason: null,
  state: 'disconnected',
  user_id: null,
  challenge: null,
  error: null,
};
const matrixPending: MatrixAccountStatus = {
  ...disconnected,
  state: 'pending',
  challenge: {
    verification_uri: 'https://signin.willow.example/activate',
    verification_uri_complete: 'https://signin.willow.example/activate?code=PINE-MOTH',
    user_code: 'PINE-MOTH',
    expires_at: '2032-05-06T09:40:00Z',
  },
};
const matrixConnected: MatrixAccountStatus = {
  ...disconnected,
  state: 'connected',
  user_id: matrixId,
};
const matrixStates = new Map<string, MatrixAccountStatus>([
  ['disconnected', disconnected],
  [
    'unavailable',
    { ...disconnected, available: false, reason: 'This homeserver does not offer device sign-in.' },
  ],
  ['pending', matrixPending],
  ['connected', matrixConnected],
  ['reconnect', { ...disconnected, state: 'reconnect' }],
  [
    'error',
    {
      ...disconnected,
      error: 'This sign-in was for a different Matrix account. Sign in as @river:willow.example.',
    },
  ],
]);
let matrixStatus = matrix ? matrixStates.get(matrix) : undefined;
let matrixBeforePending = disconnected;
let matrixPolls = 0;
const archive = '/api/connections/agents/archive';
const devicePath = `${archive}/matrix-device`;
const identity = { device_id: 'AGENT', fingerprint: 'fixture-fingerprint' };
const off = { allowed: true, state: 'off', reason: null };
const on = { ...off, ...identity, state: 'on' };
let device =
  rooms === 'on' || rooms === 'unverified'
    ? on
    : rooms === 'error'
      ? { ...off, state: 'error', reason: 'The device could not sign in. It will try again.' }
      : off;
let verified = rooms === 'on';
const agentDevice: AgentDeviceHost = {
  prepare: async () => true,
  isVerified: async () => verified,
  verify: async (id, fingerprint) => {
    if (id !== identity.device_id || fingerprint !== identity.fingerprint)
      throw new Error('The device key does not match.');
    verified = true;
  },
  exportRoomKeys: async () => [{ key_file: 'example key file', passphrase: 'example passphrase' }],
};
const fixtureApi = new Map<string, object>([
  [
    '/api/connections',
    {
      agents: [
        {
          agent_name: 'archive',
          agent_display_name: rooms ? 'Mind' : 'Archive agent',
          is_shared: false,
          can_use: true,
          managers: [],
          mcp_available: true,
          services: services.map(({ provider, name, shared }) => ({
            provider,
            is_shared: shared,
            can_manage: !shared,
            display_name: name,
            description: '',
            icon: null,
            tools: [provider],
            consent_group: null,
          })),
          tools: [
            ...services.map(({ provider, tool }) => ({
              name: provider,
              display_name: tool,
              description: '',
              icon: null,
              provider,
              mcp_available: true,
            })),
            ...(rooms || matrixStatus
              ? [
                  {
                    name: 'matrix_user',
                    display_name: 'Matrix as you',
                    description: 'Read and send messages',
                    provider: null,
                    icon: null,
                    mcp_available: false,
                  },
                ]
              : []),
          ],
        },
      ],
    },
  ],
  [`${archive}/state`, { connected: { notes: false, calendar: true }, egress_services: null }],
  ...services.map(({ provider, shared }): [string, object] => [
    `${archive}/${provider}/status`,
    {
      provider,
      connected: shared,
      can_connect: !shared,
      reset_required: false,
      account_label: shared ? 'Garden plans' : null,
      service_account: false,
    },
  ]),
  [
    '/api/connections/egress',
    {
      agents: [
        {
          agent_name: 'archive',
          agent_display_name: 'Archive agent',
          shared: false,
          scope: 'user_agent',
          scope_agents: [],
          managers: [],
          can_manage: true,
          inactive_services: [],
          services: [
            {
              name: 'coastal',
              display_name: 'Coastal monitoring station',
              description: 'Read tide and wave forecasts.',
              source: 'config',
              rules: [{ host: 'tide.example', port: null, path_prefix: '/', auth_type: 'bearer' }],
              restrict_only: false,
              read_only_supported: false,
              admin_key: false,
              github_app_repositories: null,
              is_shared: false,
              can_manage: true,
              configured: false,
              active_source: null,
              key_configured: false,
              key_updated_at: null,
              oauth: null,
            },
          ],
        },
      ],
    },
  ],
  ['/api/connections/model-accounts', { accounts: [] }],
  ['/api/connections/mcp/selection', { enabled: !rooms, agents: {} }],
  [
    '/api/connections/mcp/clients',
    {
      enabled: true,
      clients: [
        {
          id: 'notes',
          client_name: 'Notes desktop',
          redirect_uri: null,
          created_at: null,
          last_used_at: null,
          idle_expires_at: 2000000000,
          expires_at: 2100000000,
        },
      ],
    },
  ],
]);
const request: ConnectionsWorkspaceProps['request'] = async (path, { method }, read) => {
  if (path === matrixPath || (path === matrixPendingPath && method === 'DELETE')) {
    if (!matrixStatus) return read(new Response(null, { status: 404 }));
    if (method === 'POST') {
      if (matrixStatus.state !== 'pending') matrixBeforePending = matrixStatus;
      matrixStatus = matrixPending;
      matrixPolls = 2;
    }
    if (method === 'GET' && matrixPolls > 0 && --matrixPolls === 0) matrixStatus = matrixConnected;
    if (method === 'DELETE') {
      if (path === matrixPath) matrixStatus = disconnected;
      else if (matrixStatus.state === 'pending') matrixStatus = matrixBeforePending;
      matrixPolls = 0;
    }
    return read(Response.json(matrixStatus));
  }
  if (path === devicePath) {
    if (method === 'POST') {
      if (rooms === 'turning-on') await new Promise((resolve) => setTimeout(resolve, 8000));
      device = on;
    }
    if (method === 'DELETE') {
      device = off;
      verified = false;
    }
    return read(Response.json(device));
  }
  if (path === `${devicePath}/keys` && method === 'POST')
    return read(Response.json({ imported: verified ? 1 : 0 }, { status: verified ? 200 : 400 }));
  if (method === 'GET' && path === `${archive}/avatar`) {
    return read(new Response(null, { status: 404 }));
  }
  const value = fixtureApi.get(path);
  if (method !== 'GET' || !value) throw new Error(`Unexpected fixture request: ${method} ${path}`);
  return read(Response.json(value));
};

if (params.has('rtl')) document.documentElement.dir = 'rtl';
document.documentElement.className = `${configClass} ${varsClass} ${dark ? darkTheme : lightTheme}`;
const hostStyle: CSSProperties & Record<`--mindroom-connections-${string}`, string> = {
  display: 'flex',
  flex: 1,
  minBlockSize: 0,
  color: color.Surface.OnContainer,
  backgroundColor: color.Surface.Container,
  '--mindroom-connections-background': color.Surface.Container,
  '--mindroom-connections-foreground': color.Surface.OnContainer,
  '--mindroom-connections-border': color.Surface.ContainerLine,
  '--mindroom-connections-muted': color.SurfaceVariant.OnContainer,
  '--mindroom-connections-surface': color.SurfaceVariant.Container,
  '--mindroom-connections-accent': color.Primary.Main,
  '--mindroom-connections-accent-foreground': color.Primary.OnMain,
};

function Fixture() {
  const [view, navigate] = useState<ConnectionsView>('overview');
  return (
    <>
      {!rooms && (
        <p className="hidden bg-primary" style={{ marginBlock: 9 }}>
          Outside the workspace
        </p>
      )}
      <div data-theme={dark ? 'dark' : 'light'} style={hostStyle}>
        <Suspense fallback={<p>Loading workspace…</p>}>
          <Workspace
            view={view}
            agentDevice={rooms ? agentDevice : undefined}
            matrixAccount={{ locale: 'en' }}
            navigate={navigate}
            onBack={() => navigate('overview')}
            backendOrigin={gateway}
            request={request}
            identity={{
              matrix_user_id: matrix ? matrixId : '@alice:example.com',
              display_name: matrix ? 'River Moss' : 'Alice',
              email: null,
              is_administrator: false,
              egress_enabled: params.has('keys'),
              contacts_enabled: false,
              dashboard_url: '/dashboard',
            }}
          />
        </Suspense>
      </div>
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing Connections fixture root');
createRoot(root).render(<Fixture />);
