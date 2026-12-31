// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import {
  ConnectionsWorkspace,
  type ConnectionsWorkspaceProps,
  type MatrixAccountStatus,
} from '@mindroom/connections-ui';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const path = '/api/connections/matrix-account';
const pendingPath = `${path}/pending`;
const title = 'Connect my Matrix account';
const accountTitle = 'Matrix account';
const subject = '@reed:sparrow.example';
const disconnected: MatrixAccountStatus = {
  available: true,
  reason: null,
  state: 'disconnected',
  user_id: null,
  challenge: null,
  error: null,
};
const challenge = {
  verification_uri: 'https://signin.sparrow.example/device',
  verification_uri_complete: 'https://signin.sparrow.example/device?code=FERN-LARK',
  user_code: 'FERN-LARK',
  expires_at: '2032-08-09T14:25:00Z',
};
const pending: MatrixAccountStatus = { ...disconnected, state: 'pending', challenge };
const connected: MatrixAccountStatus = { ...disconnected, state: 'connected', user_id: subject };
const reconnect: MatrixAccountStatus = { ...disconnected, state: 'reconnect' };
const reason = 'The homeserver does not offer device sign-in.';
const wrongAccount = 'Sign in as @reed:sparrow.example to connect this account.';

function fakeServer(initial: MatrixAccountStatus | null = disconnected) {
  let state = initial;
  let beforePending = disconnected;
  const calls: {
    route: string;
    method: string | undefined;
    signal: AbortSignal | null | undefined;
  }[] = [];
  const request: ConnectionsWorkspaceProps['request'] = async (route, init, read) => {
    if (route === '/api/connections') return read(Response.json({ agents: [] }));
    if (route === '/api/connections/model-accounts') return read(Response.json({ accounts: [] }));
    if (route === '/api/connections/mcp/selection') return read(Response.json({ enabled: true }));
    const { method, body, signal } = init;
    if (route !== path && !(route === pendingPath && method === 'DELETE'))
      throw new Error(`Unexpected fixture request: ${method} ${route}`);
    calls.push({ route, method, signal });
    if (method === 'POST') {
      expect(body).toBe('{}');
      if (state && state.state !== 'pending') beforePending = state;
      state = pending;
    } else {
      expect(body).toBeUndefined();
      if (method === 'DELETE') {
        if (route === path) state = disconnected;
        else if (state?.state === 'pending') state = beforePending;
      }
    }
    return read(state ? Response.json(state) : new Response(null, { status: 404 }));
  };
  return { request, calls, report: (next: MatrixAccountStatus) => (state = next) };
}

function workspace(
  request: ConnectionsWorkspaceProps['request'],
  view: ConnectionsWorkspaceProps['view'] = 'overview'
) {
  return (
    <ConnectionsWorkspace
      view={view}
      backendOrigin="https://gateway.sparrow.example"
      identity={{
        matrix_user_id: subject,
        display_name: 'Reed Finch',
        email: null,
        is_administrator: false,
        egress_enabled: false,
        contacts_enabled: false,
        dashboard_url: '/dashboard',
      }}
      request={request}
      matrixAccount={{ locale: 'en' }}
      navigate={() => {}}
      onBack={() => {}}
    />
  );
}

const show = (server: ReturnType<typeof fakeServer>) =>
  act(async () => render(workspace(server.request)));
const card = (name = title) => within(screen.getByRole('group', { name }));
const button = (name: string, heading = title) => card(heading).getByRole('button', { name });
const click = (element: HTMLElement) => act(async () => fireEvent.click(element));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('omits the entry when status is 404', async () => {
  const server = fakeServer(null);
  await show(server);
  expect(server.calls.map(({ method }) => method)).toEqual(['GET']);
  expect(screen.queryByRole('heading', { name: title })).toBeNull();
});

it('explains unavailability and renders the failed attempt as plain text', async () => {
  await show(fakeServer({ ...disconnected, available: false, reason, error: wrongAccount }));
  expect(card().getByText(reason)).toBeTruthy();
  expect(card().getByRole('alert').textContent).toBe(wrongAccount);
  expect(card().queryByRole('button', { name: 'Connect' })).toBeNull();
});

it('connects, copies the pending code, polls until connected, then confirms disconnect', async () => {
  const server = fakeServer();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  await show(server);
  expect(card().getByText(/read and send messages as you when you ask them/)).toBeTruthy();
  await click(button('Connect'));
  expect(card().getByText(challenge.user_code)).toBeTruthy();
  expect(card().getByRole('link', { name: 'Open Matrix sign-in' }).getAttribute('href')).toBe(
    challenge.verification_uri_complete
  );
  expect(card().getByText('Code expires:', { exact: false }).querySelector('time')?.dateTime).toBe(
    '2032-08-09T14:25:00.000Z'
  );
  await click(button('Copy code'));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(challenge.user_code);
  expect(card().getByRole('status').textContent).toContain('Copied');

  await advance(2500);
  expect(button('Cancel')).toBeTruthy();
  server.report(connected);
  await advance(2500);
  expect(card(accountTitle).getByRole('status').textContent).toBe(subject);
  await advance(5000);
  expect(server.calls.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET', 'GET']);

  await click(button('Disconnect', accountTitle));
  const dialog = within(screen.getByRole('dialog', { name: 'Disconnect your Matrix account?' }));
  expect(server.calls).toHaveLength(4);
  await click(dialog.getByRole('button', { name: 'Disconnect' }));
  expect(button('Connect')).toBeTruthy();
  expect(server.calls.at(-1)).toMatchObject({ method: 'DELETE', route: path });
});

it('can reconnect an expired sign-in and cancel it before the next poll', async () => {
  const server = fakeServer(reconnect);
  await show(server);
  expect(card(accountTitle).getByText('Your Matrix sign-in expired.')).toBeTruthy();
  expect(button('Disconnect', accountTitle)).toBeTruthy();
  await click(button('Reconnect', accountTitle));
  await click(button('Cancel'));
  await advance(5000);
  expect(button('Reconnect', accountTitle)).toBeTruthy();
  expect(server.calls.map(({ method }) => method)).toEqual(['GET', 'POST', 'DELETE']);
  expect(server.calls.at(-1)).toMatchObject({ method: 'DELETE', route: pendingPath });
});

it.each([
  ['javascript:void(0)', 'http://127.0.0.1:8765/activate', 'http://127.0.0.1:8765/activate'],
  [null, challenge.verification_uri, challenge.verification_uri],
  ['javascript:void(0)', 'http://signin.sparrow.example/device', null],
] as const)('only offers a safe verification link (%s, %s)', async (complete, uri, expected) => {
  await show(
    fakeServer({
      ...pending,
      challenge: { ...challenge, verification_uri_complete: complete, verification_uri: uri },
    })
  );
  const link = card().queryByRole('link', { name: 'Open Matrix sign-in' });
  expect(link?.getAttribute('href') ?? null).toBe(expected);
  if (!expected) expect(card().getByText('Browser link unavailable')).toBeTruthy();
});

it('aborts status and stops polling on leaving the Connections overview', async () => {
  const server = fakeServer(pending);
  const view = await show(server);
  await advance(2500);
  const signal = server.calls.at(-1)?.signal;
  expect(signal?.aborted).toBe(false);
  await act(async () => view.rerender(workspace(server.request, 'apps')));
  expect(signal?.aborted).toBe(true);
  await advance(5000);
  expect(server.calls).toHaveLength(2);
});
