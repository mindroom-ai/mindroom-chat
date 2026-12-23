// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ClientEvent, MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { matrixRoute } from '../../messages/reminders/__tests__/fixtures';
import { agentId, makeUiRoom, roomId } from '../../ui-actions/testUtils';
import { PersonalStatusBar } from './PersonalStatusBar';
import PersonalStatusHost from './PersonalStatusHost';
import { personalStatusAtom } from './personalStatusState';

const transports = vi.hoisted(() => ({ candidates: [] as MindroomTransport[] }));
vi.mock('../../messages/reminders/useRemindersTransport', () => ({
  useRemindersTransports: () => ({ ...transports, discoveryPending: false }),
}));

const now = new Date('2026-12-22T18:00:00Z');
const own = { set_by_agent: null, set_at: now.toISOString(), source_url: null };
const tired = {
  text: 'Tired',
  expires_at: '2026-12-22T20:15:30Z',
  set_by_agent: agentId,
  set_at: '2026-12-22T17:45:00Z',
  source_url: `https://matrix.to/#/${roomId}/$source`,
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Address() {
  return <output>{useLocation().pathname}</output>;
}

/** The host and the bar against a small server that keeps one status, or has no such route. */
function setup(initial: object | null, supported = true) {
  const { mx, room } = makeUiRoom();
  const { route, send } = matrixRoute();
  transports.candidates = [route];
  const server = { status: initial, failing: false };
  send.mockImplementation(async (path, init) => {
    if (path.startsWith('/api/reminders')) return Response.json({ items: [], next_cursor: null });
    if (!supported) return Response.json({ detail: 'Not Found' }, { status: 404 });
    if (server.failing) return Response.json({ detail: 'Hidden traceback' }, { status: 500 });
    if (init?.method === 'PUT')
      server.status = { ...(JSON.parse(init.body as string) as object), ...own };
    if (init?.method === 'DELETE') {
      server.status = null;
      return new Response(null, { status: 204 });
    }
    return Response.json({ status: server.status });
  });
  const store = createStore();
  render(
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <PersonalStatusHost />
            <PersonalStatusBar room={room} />
            <Address />
          </MemoryRouter>
        </QueryClientProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const calls = (method: string) =>
    send.mock.calls.filter(
      ([path, init]) => path === '/api/personal-status' && init?.method === method
    );
  return { calls, mx, send, server, store };
}

const bar = () => screen.queryByRole('group', { name: 'Status' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const textField = () =>
  screen.getByRole<HTMLInputElement>('textbox', { name: 'What are you up to?' });

it('names the agent, the text and the end, and Keep saves the same status as the person’s', async () => {
  const { calls, store } = setup(tired);
  await screen.findByRole('button', { name: 'Keep' });
  // The container query shows one of the two texts: with the time, or without where it is narrow.
  expect(bar()?.textContent).toMatch(
    /Tired.*until \d+:15.* · Set by helper at \d+:45.*Set by helper/
  );
  press('Keep');
  await waitFor(() => expect(bar()).toBeNull());
  expect(calls('PUT').map(([, init]) => init?.body)).toEqual([
    JSON.stringify({ text: tired.text, expires_at: '2026-12-22T20:15:30.000Z' }),
  ]);
  expect(store.get(personalStatusAtom)?.status).toMatchObject({
    text: 'Tired',
    set_by_agent: null,
  });
});

it('Keep in the last minute asks for an end the server accepts', async () => {
  const { calls } = setup({ ...tired, expires_at: '2026-12-22T18:00:40Z' });
  await screen.findByRole('button', { name: 'Keep' });
  press('Keep');
  await waitFor(() => expect(calls('PUT')).toHaveLength(1));
  const body = JSON.parse(calls('PUT')[0]?.[1]?.body as string) as { expires_at: string };
  const left = Date.parse(body.expires_at) - Date.now();
  expect(left).toBeGreaterThan(110_000);
  expect(left).toBeLessThanOrEqual(120_000);
});

it.each(['bar', 'dialog'])('opens the message the status was set from in the %s', async (place) => {
  setup(tired);
  await screen.findByRole('button', { name: 'Keep' });
  if (place === 'dialog') {
    press('Change');
    expect(screen.getByRole('dialog').textContent).toMatch(/Set by helper at \d+:45/);
  }
  const link = { name: 'Open the message helper set this from' };
  fireEvent.click(screen.getAllByRole('button', link).at(-1)!);
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() =>
    expect(decodeURIComponent(screen.getByRole('status').textContent)).toMatch(
      new RegExp(`/${roomId}/\\$source`)
    )
  );
});

it('says who set it without a link where the message is not known', async () => {
  setup({ ...tired, source_url: null });
  await screen.findByRole('button', { name: 'Keep' });
  expect(bar()?.textContent).toMatch(/helper/);
  expect(screen.queryByRole('button', { name: /Open the message/ })).toBeNull();
});

it('Discard removes the agent’s status', async () => {
  const { calls, store } = setup(tired);
  await screen.findByRole('button', { name: 'Discard' });
  press('Discard');
  await waitFor(() => expect(bar()).toBeNull());
  expect(calls('DELETE')).toHaveLength(1);
  expect(store.get(personalStatusAtom)?.status).toBeNull();
});

it('Change opens the dialog with the status and keeps its end until another is chosen', async () => {
  const { calls } = setup(tired);
  await screen.findByRole('button', { name: 'Change' });
  press('Change');
  expect(textField().value).toBe('Tired');
  fireEvent.change(textField(), { target: { value: '  Napping ' } });
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(bar()).toBeNull();
  expect(calls('PUT')[0]?.[1]?.body).toBe(
    JSON.stringify({ text: 'Napping', expires_at: '2026-12-22T20:15:30.000Z' })
  );
});

it('says that a save failed, in the bar and in the dialog, and keeps what the person typed', async () => {
  const { server } = setup(tired);
  await screen.findByRole('button', { name: 'Keep' });
  server.failing = true;
  press('Keep');
  expect((await screen.findByRole('alert')).textContent).toMatch(/Could not update your status/);
  expect(screen.queryByText(/Hidden traceback/)).toBeNull();
  press('Change');
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(textField(), { target: { value: 'Resting' } });
  press('Save');
  await dialog.findByRole('alert');
  expect(textField().value).toBe('Resting');
});

it('forgets a failed Keep when the agent sets another status', async () => {
  const { server } = setup(tired);
  await screen.findByRole('button', { name: 'Keep' });
  server.failing = true;
  press('Keep');
  await screen.findByRole('alert');
  server.failing = false;
  fireEvent.focus(window);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.queryByRole('alert')).not.toBeNull();
  server.status = { ...tired, text: 'Resting' };
  fireEvent.focus(window);
  await waitFor(() => expect(bar()?.textContent).toMatch(/Resting/));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('drops a status that ended while the computer slept, also when the server is away', async () => {
  const { server } = setup(tired);
  await screen.findByRole('button', { name: 'Keep' });
  server.failing = true;
  // The clock moves on without the timers, as in sleep.
  vi.setSystemTime('2026-12-22T21:00:00Z');
  fireEvent.focus(window);
  expect(bar()).toBeNull();
});

it('a refresh asks anew instead of joining a request from before', async () => {
  const { calls, send, store } = setup(null);
  await waitFor(() => expect(store.get(personalStatusAtom)).toBeDefined());
  let answerOld: (response: Response) => void = () => undefined;
  const old = new Promise<Response>((resolve) => {
    answerOld = resolve;
  });
  send.mockReturnValueOnce(old).mockResolvedValueOnce(Response.json({ status: tired }));
  act(() => store.get(personalStatusAtom)?.refresh());
  await waitFor(() => expect(calls('GET')).toHaveLength(2));
  act(() => store.get(personalStatusAtom)?.refresh());
  await waitFor(() => expect(bar()).not.toBeNull());
  await act(async () => {
    answerOld(Response.json({ status: null }));
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(calls('GET')).toHaveLength(3);
  expect(bar()).not.toBeNull();
});

it('goes away by itself at the end time', async () => {
  setup({ ...tired, expires_at: '2026-12-22T18:00:40Z' });
  await screen.findByRole('button', { name: 'Keep' });
  await act(() => vi.advanceTimersByTimeAsync(41_000));
  expect(bar()).toBeNull();
});

it.each([
  ['the person’s own status', { ...tired, set_by_agent: null }],
  ['an ended status', { ...tired, expires_at: '2026-12-22T17:59:00Z' }],
  ['no status', null],
])('shows no bar for %s', async (_name, status) => {
  const { store } = setup(status);
  await waitFor(() => expect(store.get(personalStatusAtom)).toBeDefined());
  expect(bar()).toBeNull();
});

it('offers nothing and stops asking when the server lacks the feature', async () => {
  const { calls, store } = setup(tired, false);
  await waitFor(() => expect(calls('GET')).toHaveLength(1));
  await act(() => vi.advanceTimersByTimeAsync(180_000));
  fireEvent.focus(window);
  act(() => onlineManager.setOnline(false));
  act(() => onlineManager.setOnline(true));
  fireEvent.online(window);
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(store.get(personalStatusAtom)).toBeUndefined();
  expect(bar()).toBeNull();
  expect(calls('GET')).toHaveLength(1);
});

it('sets a new status for two hours from when it is saved, unless another end is chosen', async () => {
  const { calls, store } = setup(null);
  await waitFor(() => expect(store.get(personalStatusAtom)).toBeDefined());
  act(() => store.get(personalStatusAtom)?.edit());
  const pressed = () => screen.getByRole('button', { pressed: true }).textContent;
  expect(pressed()).toBe('2 hours');
  expect(screen.queryByRole('button', { name: 'Clear status' })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  expect(textField().maxLength).toBe(200);
  fireEvent.change(textField(), { target: { value: 'Focus mode' } });
  press('30 minutes');
  expect(pressed()).toBe('30 minutes');
  press('2 hours');
  await act(() => vi.advanceTimersByTimeAsync(300_000));
  const saved = Date.now();
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const body = JSON.parse(calls('PUT')[0]?.[1]?.body as string) as { expires_at: string };
  expect(Date.parse(body.expires_at) - saved).toBeLessThan(7_201_000);
  expect(Date.parse(body.expires_at) - saved).toBeGreaterThanOrEqual(7_200_000);
  act(() => store.get(personalStatusAtom)?.edit());
  press('Clear status');
  await waitFor(() => expect(store.get(personalStatusAtom)?.status).toBeNull());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('asks again every minute, on focus, and soon after an agent wrote here', async () => {
  const { calls, mx, server } = setup(null);
  await waitFor(() => expect(calls('GET')).toHaveLength(1));
  await act(() => vi.advanceTimersByTimeAsync(60_500));
  expect(calls('GET')).toHaveLength(2);
  fireEvent.focus(window);
  await waitFor(() => expect(calls('GET')).toHaveLength(3));
  // The sync announces an edit here also when the SDK holds it back from an unopened thread.
  // An encrypted one says in its envelope that the reply ended.
  const reply = (id: string, status?: string, sender = agentId, room_id = roomId) =>
    act(async () => {
      const content = {
        msgtype: 'm.text',
        body: 'Hi',
        'io.mindroom.stream_status': status,
        'm.relates_to': { rel_type: 'm.replace', event_id: '$in-unopened-thread' },
      };
      const event = new MatrixEvent({
        event_id: id,
        room_id,
        sender,
        type: 'm.room.encrypted',
        origin_server_ts: Date.now(),
        content,
      });
      mx.emit(ClientEvent.Event, event);
      await vi.advanceTimersByTimeAsync(3_000);
    });
  await reply('$person', 'completed', '@bob:example.org');
  await reply('$streaming', 'streaming');
  await reply('$elsewhere', 'completed', agentId, '!other:example.org');
  expect(calls('GET')).toHaveLength(3);
  server.status = tired;
  await reply('$done', 'completed');
  expect(calls('GET')).toHaveLength(4);
  expect(bar()).not.toBeNull();
  // The answer to `/now clear` is no run, so it has no status of its own.
  server.status = null;
  await reply('$now');
  expect(calls('GET')).toHaveLength(5);
  expect(bar()).toBeNull();
});
