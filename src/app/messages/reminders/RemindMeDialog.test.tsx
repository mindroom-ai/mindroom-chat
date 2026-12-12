// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installOverlayFocus } from '../../lib/overlayFocus';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { matrixRoute, reminder } from './__tests__/fixtures';
import { formatDateTimeLocalValue } from './reminderPresets';
import { RemindMeDialog } from './RemindMeDialog';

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

function setup(mode: 'create' | 'edit' = 'create', original = reminder) {
  const { mx } = makeUiRoom();
  const { route, send } = matrixRoute();
  function Fixture() {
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
const time = () => screen.getByLabelText<HTMLInputElement>('Reminder time');
const note = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Note (optional)' });

it('creates from a relative preset and note, recomputes at submit, confirms and restores opener', async () => {
  const { send, opener } = setup();
  send.mockResolvedValue(Response.json(reminder, { status: 201 }));
  const preset = screen.getByRole('button', { name: 'In 20 min' });
  fireEvent.click(preset);
  expect(preset.getAttribute('aria-pressed')).toBe('true');
  expect(time().value).toBe(formatDateTimeLocalValue(new Date(now.getTime() + 20 * 60_000)));
  expect(note().maxLength).toBe(500);
  fireEvent.change(note(), { target: { value: 'Bring notes' } });
  vi.setSystemTime(now.getTime() + 5 * 60_000);
  fireEvent.click(save());
  await screen.findByText('Reminder set.');
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({
      room_id: reminder.room_id,
      event_id: reminder.event_id,
      thread_root_id: '$thread',
      due_at: new Date(now.getTime() + 25 * 60_000).toISOString(),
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

it('previews and saves the later instant when a preset repeats the original local time', async () => {
  vi.stubEnv('TZ', 'America/New_York');
  vi.setSystemTime(new Date('2026-11-01T05:50:00Z'));
  const original = { ...reminder, due_at: '2026-11-01T05:10:00.000Z' };
  const due_at = '2026-11-01T06:10:00.000Z';
  const { send } = setup('edit', original);
  send.mockResolvedValue(Response.json({ ...original, due_at }));
  const preview = () => document.getElementById(time().getAttribute('aria-describedby') ?? '');
  const preset = screen.getByRole('button', { name: 'In 20 min' });
  expect(preview()?.textContent).toContain('EDT');
  expect(save().disabled).toBe(true);
  fireEvent.click(preset);
  expect(time().value).toBe('2026-11-01T01:10');
  expect(preview()?.textContent).toContain('EST');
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
    fireEvent.change(time(), { target: { value: formatDateTimeLocalValue(due) } });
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
  fireEvent.change(time(), { target: { value: formatDateTimeLocalValue(now) } });
  fireEvent.click(save());
  expect(screen.getByRole('alert').textContent).toMatch(/at least 30 seconds/);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Tomorrow 9:00 AM' }));
  fireEvent.click(save());
  expect((await screen.findByRole('alert')).textContent).toMatch(/reached the reminder limit/);
  expect(screen.queryByText(/hidden traceback/)).toBeNull();
  expect(send).toHaveBeenCalledOnce();
});
