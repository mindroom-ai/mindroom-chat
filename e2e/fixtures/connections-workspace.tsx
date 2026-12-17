import type { ConnectionsView, ConnectionsWorkspaceProps } from '@mindroom/connections-ui';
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
const fixtureApi = new Map<string, object>([
  [
    '/api/connections',
    {
      agents: [
        {
          agent_name: 'archive',
          agent_display_name: 'Archive agent',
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
          tools: services.map(({ provider, tool }) => ({
            name: provider,
            display_name: tool,
            description: '',
            icon: null,
            provider,
            mcp_available: true,
          })),
        },
      ],
    },
  ],
  [
    '/api/connections/agents/archive/state',
    { connected: { notes: false, calendar: true }, egress_services: null },
  ],
  ['/api/connections/model-accounts', { accounts: [] }],
  ['/api/connections/mcp/selection', { enabled: true, agents: {} }],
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
  if (method === 'GET' && path === '/api/connections/agents/archive/avatar') {
    return read(new Response(null, { status: 404 }));
  }
  const value = fixtureApi.get(path);
  if (method !== 'GET' || !value) throw new Error(`Unexpected fixture request: ${method} ${path}`);
  return read(Response.json(value));
};

const dark = new URLSearchParams(window.location.search).has('dark');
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
      <p className="hidden bg-primary" style={{ marginBlock: 9 }}>
        Outside the workspace
      </p>
      <div data-theme={dark ? 'dark' : 'light'} style={hostStyle}>
        <Suspense fallback={<p>Loading workspace…</p>}>
          <Workspace
            view={view}
            navigate={navigate}
            onBack={() => navigate('overview')}
            backendOrigin={gateway}
            request={request}
            identity={{
              matrix_user_id: '@reader:example.test',
              display_name: 'Reader',
              email: null,
              is_administrator: false,
              egress_enabled: false,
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
