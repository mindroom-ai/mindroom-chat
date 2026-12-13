// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { matrixRoute, reminder } from '../../messages/reminders/__tests__/fixtures';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { RemindersList } from './RemindersList';

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

function setup() {
  const { mx } = makeUiRoom();
  const { route, send } = matrixRoute();
  const mount = () =>
    render(
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <RemindersList route={route} />
          </MemoryRouter>
        </QueryClientProvider>
      </MatrixClientProvider>
    );
  return { send, mount };
}

it('filters by status and pages with opaque cursors without repeating a reminder or cursor', async () => {
  const { send, mount } = setup();
  const second = { ...reminder, reminder_id: 'rem-2', note: 'From the second page' };
  send
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: 'x+/=' }))
    .mockResolvedValueOnce(Response.json({ items: [reminder, second], next_cursor: 'x+/=' }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
    .mockResolvedValueOnce(
      Response.json({ items: [{ ...second, status: 'cancelled' }], next_cursor: null })
    )
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }));
  mount();
  const filters = within(screen.getByRole('group', { name: 'Reminder status' }));
  expect(filters.getByRole('button', { name: 'Pending' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  await screen.findByText('Follow up');
  fireEvent.click(screen.getByRole('button', { name: 'Show more reminders' }));
  await screen.findByText('From the second page');
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Show more reminders' })).toBeNull();
  fireEvent.click(filters.getByRole('button', { name: 'Delivered' }));
  await screen.findByText('No delivered reminders.');
  fireEvent.click(filters.getByRole('button', { name: 'Cancelled' }));
  await screen.findByText('From the second page');
  expect(screen.queryByRole('button', { name: 'Cancel reminder' })).toBeNull();
  fireEvent.click(filters.getByRole('button', { name: 'Failed' }));
  await screen.findByText('No failed reminders.');
  expect(send.mock.calls.map(([path]) => path)).toEqual([
    '/api/reminders?status=pending&limit=100',
    '/api/reminders?status=pending&limit=100&cursor=x%2B%2F%3D',
    '/api/reminders?status=delivered&limit=25',
    '/api/reminders?status=cancelled&limit=25',
    '/api/reminders?status=failed&limit=25',
  ]);
});

it('refreshes the open Pending list, showing overdue reminders until they are delivered', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(reminder.due_at).getTime() - 30_000);
  const { send, mount } = setup();
  send
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }));
  mount();
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(screen.getByText('Follow up')).toBeTruthy();
  expect(screen.queryByText('Overdue')).toBeNull();
  expect(send).toHaveBeenCalledOnce();

  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText('Overdue')).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(2);

  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText('No pending reminders.')).toBeTruthy();
  expect(screen.queryByText('Follow up')).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);

  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(send).toHaveBeenCalledTimes(3);
});

it('waits for reconnect before showing an empty result for an uncached filter', async () => {
  const { send, mount } = setup();
  send
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }));
  mount();
  await screen.findByText('Follow up');

  const waiting = 'Waiting for a connection to load reminders…';
  act(() => onlineManager.setOnline(false));
  fireEvent.click(screen.getByRole('button', { name: 'Delivered' }));
  expect(screen.getByRole('status').textContent).toBe(waiting);
  expect(screen.queryByText('No delivered reminders.')).toBeNull();
  expect(send).toHaveBeenCalledOnce();

  act(() => onlineManager.setOnline(true));
  await screen.findByText('No delivered reminders.');
  expect(screen.queryByText(waiting)).toBeNull();
  expect(send.mock.calls.map(([path]) => path)).toEqual([
    '/api/reminders?status=pending&limit=100',
    '/api/reminders?status=delivered&limit=25',
  ]);
});

it.each([
  { status: 409, stillPending: true, feedback: /already being delivered/ },
  { status: 409, stillPending: false, feedback: /already being delivered/ },
  { status: 404, stillPending: false, feedback: /no longer available/ },
])(
  'locks a cancellation until HTTP $status and shows feedback (still pending: $stillPending)',
  async ({ status, stillPending, feedback }) => {
    const { send, mount } = setup();
    let finish!: (response: Response) => void;
    send
      .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }))
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finish = resolve;
        })
      )
      .mockResolvedValueOnce(
        Response.json({ items: stillPending ? [reminder] : [], next_cursor: null })
      );
    mount();
    const cancel = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Cancel reminder',
    });
    act(() => {
      cancel.click();
      cancel.click();
    });
    expect(
      (await screen.findByRole<HTMLButtonElement>('button', { name: 'Cancelling…' })).disabled
    ).toBe(true);
    expect(screen.getByText('Follow up')).toBeTruthy();
    await act(async () => finish(Response.json({ detail: 'Do not display' }, { status })));
    if (!stillPending) {
      await screen.findByText('No pending reminders.');
      expect(screen.queryByRole('listitem')).toBeNull();
    }
    expect((await screen.findByRole('alert')).textContent).toMatch(feedback);
    expect(screen.queryByText('Do not display')).toBeNull();
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'DELETE', 'GET']);
  }
);

it('clears cancellation feedback when switching status filters', async () => {
  const { send, mount } = setup();
  send
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel reminder' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/already being delivered/);

  fireEvent.click(screen.getByRole('button', { name: 'Delivered' }));
  await screen.findByText('No delivered reminders.');
  expect(screen.queryByRole('alert')).toBeNull();
});
