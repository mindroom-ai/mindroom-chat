import { expect, it, vi } from 'vitest';
import { cancelled, MindroomServerError } from '../../lib/mindroomRequestError';
import { matrixRoute, reminder } from './__tests__/fixtures';
import {
  cancelReminder,
  createReminder,
  listReminders,
  parseReminder,
  parseReminderList,
  probeReminders,
  updateReminder,
} from './api';
import { reminderErrorText } from './strings';

const input = { room_id: reminder.room_id, event_id: reminder.event_id, due_at: reminder.due_at };

it('accepts the public wire contract and strips any additional fields', () => {
  expect(parseReminder({ ...reminder, lease_token: 'not a public field' })).toEqual(reminder);
  expect(
    parseReminderList({
      items: [{ ...reminder, thread_root_id: '$reply', note: null }],
      next_cursor: 'abc=',
    })
  ).toEqual({
    items: [{ ...reminder, thread_root_id: '$reply', note: null }],
    next_cursor: 'abc=',
  });
});

it.each([
  null,
  [],
  {},
  { ...reminder, status: 'delivering' },
  { ...reminder, due_at: '2026-02-30T18:00:00Z' },
  { ...reminder, due_at: '2026-12-12T10:00:00' },
  { ...reminder, note: 'a'.repeat(501) },
  { ...reminder, note: undefined },
  { ...reminder, event_id: 1 },
  { ...reminder, thread_root_id: false },
  { ...reminder, room_id: '#alias:example.org' },
  { ...reminder, reminder_id: '../invalid' },
])('rejects a malformed record %#', (value) => {
  expect(() => parseReminder(value)).toThrow('unavailable');
});

it.each([
  { items: [] },
  { items: {}, next_cursor: null },
  { items: [null], next_cursor: null },
  { items: [], next_cursor: 1 },
])('rejects a malformed page %#', (value) =>
  expect(() => parseReminderList(value)).toThrow('unavailable')
);

it('does not parse a body for DELETE 204 and uses an idempotent GET and DELETE', async () => {
  const { send, route } = matrixRoute();
  const empty = new Response(null, { status: 204 });
  const body = vi.spyOn(empty, 'text');
  send
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }));
  await expect(cancelReminder(route, 'rem-1')).resolves.toBeUndefined();
  expect(body).not.toHaveBeenCalled();
  expect(send).toHaveBeenNthCalledWith(
    1,
    '/api/reminders/rem-1',
    expect.objectContaining({ method: 'DELETE', idempotent: true })
  );
  await expect(listReminders(route, 'failed', 25, 'x+/=')).resolves.toEqual({
    items: [],
    next_cursor: null,
  });
  expect(send).toHaveBeenNthCalledWith(
    2,
    '/api/reminders?status=failed&limit=25&cursor=x%2B%2F%3D',
    expect.objectContaining({ method: 'GET', idempotent: true })
  );
});

it('builds only allowed create fields and sends minimal changes without replaying writes', async () => {
  const { send, route } = matrixRoute();
  send.mockImplementation(async () => Response.json(reminder));
  const supplied = { ...input, status: 'delivered', other: 2 };
  await createReminder(route, supplied);
  const changedDue = '2026-12-12T21:30:00Z';
  await updateReminder(route, reminder, {
    due_at: reminder.due_at.replace('.000000Z', 'Z'),
    note: null,
  });
  await updateReminder(route, reminder, { due_at: changedDue, note: reminder.note });
  await expect(updateReminder(route, reminder, { note: reminder.note })).rejects.toMatchObject({
    kind: 'invalid',
  });
  await expect(
    updateReminder(route, { ...reminder, note: null }, { note: null })
  ).rejects.toMatchObject({ kind: 'invalid' });
  expect(
    send.mock.calls.map(([path, init]) => [path, init?.method, init?.body, init?.idempotent])
  ).toEqual([
    ['/api/reminders', 'POST', JSON.stringify(input), false],
    ['/api/reminders/rem-1', 'PATCH', '{"note":null}', false],
    ['/api/reminders/rem-1', 'PATCH', JSON.stringify({ due_at: changedDue }), false],
  ]);
});

it.each([403, 404, 405])(
  'treats HTTP %i as unsupported only at the availability boundary',
  async (status) => {
    const { send, route } = matrixRoute();
    send.mockResolvedValue(new Response('Do not render this', { status }));
    await expect(probeReminders(route)).resolves.toBe('unsupported');
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '/api/reminders?limit=1',
      expect.objectContaining({ method: 'GET', idempotent: true })
    );
  }
);

it.each([
  [404, 'not_found', 'not_found', 'not_found'],
  [405, 'unavailable', 'unavailable', 'unavailable'],
  [409, 'quota', 'conflict', 'conflict'],
  [403, 'forbidden', 'forbidden', 'forbidden'],
  [422, 'invalid', 'invalid', 'invalid'],
  [503, 'unavailable', 'unavailable', 'unavailable'],
  [500, 'unavailable', 'unavailable', 'unavailable'],
])('maps HTTP %i by write endpoint without exposing the body', async (status, post, patch, del) => {
  const { send, route } = matrixRoute();
  const response = Response.json({ detail: 'Example private traceback' }, { status });
  const body = vi.spyOn(response, 'text');
  send.mockResolvedValue(response);
  await expect(createReminder(route, input)).rejects.toMatchObject({ kind: post, message: post });
  await expect(updateReminder(route, reminder, { note: null })).rejects.toMatchObject({
    kind: patch,
  });
  await expect(cancelReminder(route, reminder.reminder_id)).rejects.toMatchObject({ kind: del });
  expect(body).not.toHaveBeenCalled();
  expect(reminderErrorText(new Error('Example private traceback'))).not.toContain('traceback');
});

it('treats a stale Matrix HTTP handshake as unavailable without replaying POST or PATCH', async () => {
  const { route, send } = matrixRoute();
  const message = 'Server restarted.';
  send.mockRejectedValue(
    new MindroomServerError(message, 409, { code: 'epoch_mismatch', message, retryable: true })
  );
  await expect(createReminder(route, input)).rejects.toMatchObject({
    kind: 'unavailable',
    message: 'unavailable',
  });
  await expect(updateReminder(route, reminder, { note: null })).rejects.toMatchObject({
    kind: 'unavailable',
    message: 'unavailable',
  });
  expect(send.mock.calls.map(([, init]) => [init?.method, init?.idempotent])).toEqual([
    ['POST', false],
    ['PATCH', false],
  ]);
});

it('distinguishes unknown outcomes from failure before dispatch and preserves cancellation', async () => {
  const { route, send } = matrixRoute();
  send
    .mockRejectedValueOnce(cancelled(true))
    .mockRejectedValueOnce(cancelled())
    .mockRejectedValueOnce(new MindroomServerError('Raw transport detail', 0))
    .mockResolvedValueOnce(new Response('{'));
  await expect(createReminder(route, input)).rejects.toMatchObject({ kind: 'outcome_unknown' });
  await expect(cancelReminder(route, reminder.reminder_id)).rejects.toMatchObject({
    kind: 'cancelled',
  });
  await expect(probeReminders(route)).rejects.toMatchObject({ kind: 'network' });
  await expect(listReminders(route, 'pending', 100)).rejects.toMatchObject({ kind: 'unavailable' });
});
