// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installOverlayFocus } from '../../lib/overlayFocus';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { matrixRoute, reminder } from './__tests__/fixtures';
import { formatDateTimeLocalValue } from '../../lib/localDate';
import { formatReminderTime } from './reminderPresets';
import { RemindMeDialog } from './RemindMeDialog';
import { useRemindersList } from './useReminders';

const now = new Date('2026-12-12T20:00:05Z');
let removeOverlayFocus: () => void;
beforeEach(() => {
  vi.setSystemTime(now);
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  removeOverlayFocus = installOverlayFocus();
});
afterEach(() => {
  cleanup();
  removeOverlayFocus();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup(mode: 'create' | 'edit' = 'create', original = reminder, withPendingList = false) {
  const { mx } = makeUiRoom();
  const { route, send } = matrixRoute();
  if (withPendingList) {
    send.mockResolvedValueOnce(Response.json({ items: [original], next_cursor: null }));
  }
  function Fixture() {
    useRemindersList(withPendingList ? route : undefined, 'pending');
    const [opener, setOpener] = useState<HTMLElement>();
    return (
      <div id="root">
        <button type="button" onClick={(event) => setOpener(event.currentTarget)}>
          Open editor
        </button>
        {opener && (
          <RemindMeDialog
            route={route}
            opener={opener}
            onClose={() => setOpener(undefined)}
            {...(mode === 'create'
              ? {
                  mode,
                  reference: {
                    room_id: reminder.room_id,
                    event_id: reminder.event_id,
                    thread_root_id: '$thread',
                  },
                }
              : { mode, reminder: original })}
          />
        )}
      </div>
    );
  }
  render(
    <MatrixClientProvider value={mx}>
      <QueryClientProvider client={new QueryClient()}>
        <Fixture />
      </QueryClientProvider>
    </MatrixClientProvider>
  );
  const opener = screen.getByRole('button', { name: 'Open editor' });
  opener.focus();
  fireEvent.click(opener);
  return { send, opener };
}

const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save reminder' });
const time = () => screen.getByRole('button', { name: 'Reminder time' });
const openTime = () => {
  fireEvent.click(time());
  return within(screen.getByRole('dialog', { name: 'Reminder time' }));
};
const chooseTime = (due: Date) => {
  const picker = openTime();
  const day = new Intl.DateTimeFormat('en', { dateStyle: 'long' }).format(due);
  fireEvent.click(picker.getByRole('button', { name: day }));
  fireEvent.change(picker.getByRole('textbox', { name: 'Time' }), {
    target: { value: formatDateTimeLocalValue(due).slice(11) },
  });
  fireEvent.click(picker.getByRole('button', { name: 'Apply' }));
};
const note = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note (optional)' });

it('creates from a relative preset and note, recomputes at submit, confirms and restores opener', async () => {
  const { send, opener } = setup();
  const due = new Date(now.getTime() + 25 * 60_000);
  send.mockResolvedValue(
    Response.json({ ...reminder, due_at: due.toISOString() }, { status: 201 })
  );
  const preset = screen.getByRole('button', { name: 'In 20 min' });
  fireEvent.click(preset);
  expect(preset.getAttribute('aria-pressed')).toBe('true');
  expect(time().textContent).toBe(formatReminderTime(new Date(now.getTime() + 20 * 60_000), 'en'));
  expect(note().maxLength).toBe(500);
  fireEvent.change(note(), { target: { value: 'Bring notes' } });
  vi.setSystemTime(now.getTime() + 5 * 60_000);
  fireEvent.click(save());
  await screen.findByText('Reminder set.');
  expect(time().textContent).toBe(formatReminderTime(due, 'en'));
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({
      room_id: reminder.room_id,
      event_id: reminder.event_id,
      thread_root_id: '$thread',
      due_at: due.toISOString(),
      note: 'Bring notes',
    })
  );
  expect(screen.getByRole('status').textContent).toBe('Reminder set.');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it('disables no-op edits and clears a note on an overdue reminder without sending a due time', async () => {
  const overdue = { ...reminder, due_at: '2026-12-12T19:00:30.000Z' };
  const { send } = setup('edit', overdue);
  send.mockResolvedValue(Response.json({ ...overdue, note: null }));
  expect(save().disabled).toBe(true);
  fireEvent.change(note(), { target: { value: '' } });
  expect(save().disabled).toBe(false);
  fireEvent.click(save());
  await screen.findByText('Reminder updated.');
  expect(send).toHaveBeenCalledExactlyOnceWith(
    '/api/reminders/rem-1',
    expect.objectContaining({ method: 'PATCH', body: '{"note":null}' })
  );
});

it('confirms an edit and lets the dialog close while the follow-up list fetch is pending', async () => {
  const { send } = setup('edit', reminder, true);
  send
    .mockResolvedValueOnce(Response.json({ ...reminder, note: null }))
    .mockReturnValueOnce(new Promise<Response>(() => undefined));
  fireEvent.change(note(), { target: { value: '' } });
  fireEvent.click(save());

  await screen.findByText('Reminder updated.');
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH', 'GET']);
  const close = screen.getByRole('button', { name: 'Close' });
  expect(close.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(close);
  expect(screen.queryByRole('dialog', { name: 'Edit reminder' })).toBeNull();
});

it('preserves existing line breaks when editing a multiline note', async () => {
  const original = { ...reminder, note: 'First line\nSecond line' };
  const { send } = setup('edit', original);
  const edited = `${original.note}!`;
  send.mockResolvedValue(Response.json({ ...original, note: edited }));
  expect(note().value).toBe(original.note);
  fireEvent.change(note(), { target: { value: `${note().value}!` } });
  fireEvent.click(save());
  await screen.findByText('Reminder updated.');
  expect(send.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ note: edited }));
});

it('previews and saves the later instant when a preset repeats the original local time', async () => {
  vi.stubEnv('TZ', 'America/New_York');
  vi.setSystemTime(new Date('2026-11-01T05:50:00Z'));
  const original = { ...reminder, due_at: '2026-11-01T05:10:00.000Z' };
  const due_at = '2026-11-01T06:10:00.000Z';
  const { send } = setup('edit', original);
  send.mockResolvedValue(Response.json({ ...original, due_at }));
  const preset = screen.getByRole('button', { name: 'In 20 min' });
  expect(time().textContent).toContain('EDT');
  expect(save().disabled).toBe(true);
  fireEvent.click(preset);
  expect(time().textContent).toContain('EST');
  fireEvent.click(openTime().getByRole('button', { name: 'Apply' }));
  expect(time().textContent).toContain('EST');
  expect(save().disabled).toBe(false);
  fireEvent.click(save());
  await screen.findByText('Reminder updated.');
  expect(send.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ due_at }));
});

it.each([reminder.note, '', null])(
  'reschedules with a custom datetime and unchanged note %j',
  async (originalNote) => {
    const original = { ...reminder, note: originalNote };
    const { send } = setup('edit', original);
    const due = new Date('2026-12-13T08:00:00Z');
    send.mockResolvedValue(Response.json({ ...original, due_at: due.toISOString() }));
    expect(save().disabled).toBe(true);
    const preset = screen.getByRole('button', { name: 'In 20 min' });
    fireEvent.click(preset);
    chooseTime(due);
    expect(preset.getAttribute('aria-pressed')).toBe('false');
    expect(time().getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.click(save());
    await screen.findByText('Reminder updated.');
    expect(send.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ due_at: due.toISOString() }));
  }
);

it('rejects missing and too-soon times and shows typed errors without backend text', async () => {
  const { send } = setup();
  send.mockResolvedValue(Response.json({ detail: 'Example hidden traceback' }, { status: 409 }));
  fireEvent.click(save());
  expect(screen.getByRole('alert').textContent).toMatch(/valid date and time/);
  chooseTime(now);
  fireEvent.click(save());
  expect(screen.getByRole('alert').textContent).toMatch(/at least 30 seconds/);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Tomorrow 9:00 AM' }));
  fireEvent.click(save());
  expect((await screen.findByRole('alert')).textContent).toMatch(/reached the reminder limit/);
  expect(screen.queryByText(/hidden traceback/)).toBeNull();
  expect(send).toHaveBeenCalledOnce();
});

it('keeps the original instant when applying the same wall time during fall-back', async () => {
  vi.stubEnv('TZ', 'America/New_York');
  const original = { ...reminder, due_at: '2026-11-01T06:10:35.000Z' };
  const { send } = setup('edit', original);
  send.mockResolvedValue(Response.json({ ...original, note: null }));
  fireEvent.click(openTime().getByRole('button', { name: 'Apply' }));
  expect(time().textContent).toContain('EST');
  expect(save().disabled).toBe(true);
  fireEvent.change(note(), { target: { value: '' } });
  fireEvent.click(save());
  await screen.findByText('Reminder updated.');
  expect(send.mock.calls[0]?.[1]?.body).toBe('{"note":null}');
});
