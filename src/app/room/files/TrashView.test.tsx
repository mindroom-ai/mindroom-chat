// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { status, testApi, trashed } from './fixtures.test.shared';
import { TrashView } from './TrashView';
import { RoomFilesError } from './types';
import { useRoomFilesMutations } from './useRoomFiles';

// The real focus trap and glass frame are exercised in Playwright.
vi.mock('../../ui/RoomDialogOverlay', () => ({
  RoomDialogOverlay: ({ children }: { children: ReactNode }) => children,
  RoomDialogFrame: ({ children, title }: { children: ReactNode; title: string }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}));

const room = { getMember: () => null } as unknown as Room;
const refresh = vi.fn();
const view = (api: ReturnType<typeof testApi>, can_write: boolean) => {
  function Harness() {
    const changes = useRoomFilesMutations(api, refresh);
    return (
      <TrashView
        api={api}
        room={room}
        status={{ ...status, can_write }}
        changes={changes}
        revision={0}
      />
    );
  }
  return render(<Harness />);
};
afterEach(() => {
  cleanup();
  refresh.mockClear();
});

it('lets a read-only actor purge an owned trash entry only after confirming its path and size', async () => {
  const api = testApi();
  view(api, false);
  fireEvent.click(await screen.findByRole('button', { name: 'Permanently delete' }));
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('Parent/Archive · 2 items, 2.5 KB');
  expect(api.purge).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));
    await Promise.resolve();
  });
  expect(api.purge).toHaveBeenCalledExactlyOnceWith(
    trashed.entry_id,
    trashed.etag,
    expect.any(AbortSignal)
  );
});

it('does not grant purge to a writer and retries a conflicting restore only on explicit choice', async () => {
  const api = testApi();
  api.trash.mockResolvedValue({ entries: [{ ...trashed, can_purge: false }], next_cursor: null });
  api.restoreTrash.mockRejectedValueOnce(
    new RoomFilesError(409, 'name_conflict', undefined, { suggested_name: 'Archive (1)' })
  );
  view(api, true);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
  expect(screen.queryByRole('button', { name: 'Permanently delete' })).toBeNull();
  expect(await screen.findByText('Suggested name: Archive (1)')).toBeTruthy();
  expect(api.restoreTrash).toHaveBeenCalledExactlyOnceWith(
    trashed.entry_id,
    trashed.etag,
    {},
    expect.any(AbortSignal)
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Restore with automatic rename' }));
    await Promise.resolve();
  });
  expect(api.restoreTrash).toHaveBeenLastCalledWith(
    trashed.entry_id,
    trashed.etag,
    { on_conflict: 'rename' },
    expect.any(AbortSignal)
  );
});

it.each([
  [409, 'restore_parent_missing'],
  [400, 'invalid_path'],
] as const)(
  'offers root recovery for an unusable original destination (%s/%s)',
  async (statusCode, code) => {
    const api = testApi();
    api.restoreTrash.mockRejectedValueOnce(new RoomFilesError(statusCode, code));
    view(api, true);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Root', current: 'location' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Choose root' }));
      await Promise.resolve();
    });
    expect(api.restoreTrash).toHaveBeenLastCalledWith(
      trashed.entry_id,
      trashed.etag,
      { parent_id: null },
      expect.any(AbortSignal)
    );
  }
);

it('shows an invalid custom restore name inline without opening the folder picker', async () => {
  const api = testApi();
  api.restoreTrash
    .mockRejectedValueOnce(new RoomFilesError(409, 'name_conflict'))
    .mockRejectedValueOnce(new RoomFilesError(400, 'invalid_path', 'The new path is too long.'));
  view(api, true);
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'Custom archive' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Restore with custom name' }));

  expect((await screen.findByRole('alert')).textContent).toBe('The new path is too long.');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.entries).not.toHaveBeenCalled();
  expect(api.restoreTrash).toHaveBeenLastCalledWith(
    trashed.entry_id,
    trashed.etag,
    { name: 'Custom archive', on_conflict: undefined },
    expect.any(AbortSignal)
  );
});
