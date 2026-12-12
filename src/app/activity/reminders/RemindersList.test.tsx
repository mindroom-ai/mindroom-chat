// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { matrixRoute, reminder } from '../../messages/reminders/__tests__/fixtures';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { RemindersList } from './RemindersList';

afterEach(() => {
  cleanup();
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

it('marks pending reminders overdue as time passes without refetching', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(reminder.due_at).getTime() - 30_000);
  const { send, mount } = setup();
  send.mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }));
  mount();
  await screen.findByText('Follow up');
  expect(screen.queryByText('Overdue')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(60_000);
  });
  expect(screen.getByText('Overdue')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

it.each([409, 404])(
  'locks a cancellation until HTTP %i and refreshes the list without optimistic removal',
  async (status) => {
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
        Response.json({ items: status === 409 ? [reminder] : [], next_cursor: null })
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
    if (status === 409)
      expect((await screen.findByRole('alert')).textContent).toMatch(/already being delivered/);
    else await screen.findByText('No pending reminders.');
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'DELETE', 'GET']);
  }
);
