// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileBrowser } from './FileBrowser';
import { FileDownloadsProvider } from './FileDownload';
import { deferred, entry, status, testApi } from './fixtures.test.shared';
import { RoomFilesError } from './types';
import { useFolderPath, useRoomFilesMutations } from './useRoomFiles';

vi.mock('../../ui/RoomDialogOverlay', () => import('./dialog.test.shared'));

const api = testApi();
const folder = {
  ...entry,
  entry_id: 'folder-one',
  kind: 'folder' as const,
  name: 'Folder',
  current_version: null,
};

function Browser({ revision, canWrite = false }: { revision: number; canWrite?: boolean }) {
  const path = useFolderPath();
  const changes = useRoomFilesMutations(api, vi.fn());
  return (
    <FileDownloadsProvider api={api}>
      <FileBrowser
        api={api}
        status={{ ...status, can_write: canWrite }}
        path={path}
        changes={changes}
        revision={revision}
        onUploadVersion={vi.fn()}
        onPreview={vi.fn()}
        onVersions={vi.fn()}
      />
    </FileDownloadsProvider>
  );
}
afterEach(() => {
  cleanup();
  api.entries.mockReset();
});

it('filters loaded entries only and follows the returned opaque cursor', async () => {
  api.entries
    .mockResolvedValueOnce({ entries: [entry], next_cursor: 'opaque+/=' })
    .mockResolvedValueOnce({ entries: [folder], next_cursor: null });
  render(<Browser revision={0} />);
  await screen.findByText(entry.name);
  expect(screen.queryByRole('button', { name: 'Upload new version' })).toBeNull();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'fold' } });
  expect(screen.queryByText(entry.name)).toBeNull();
  expect(api.entries).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByRole('button', { name: 'Folder' })).toBeTruthy();
  expect(api.entries).toHaveBeenLastCalledWith(null, 'opaque+/=', expect.any(AbortSignal));
});

it('does not reopen an unsubmitted dialog when the write grant returns', async () => {
  api.entries.mockResolvedValue({ entries: [], next_cursor: null });
  const { rerender } = render(<Browser revision={0} canWrite />);
  await screen.findByText('This folder is empty.');
  fireEvent.click(screen.getByRole('button', { name: 'Create folder' }));
  expect(screen.getByRole('dialog', { name: 'Create folder' })).toBeTruthy();

  rerender(<Browser revision={0} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  rerender(<Browser revision={0} canWrite />);
  expect(screen.getByRole('button', { name: 'Create folder' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('navigates by ID, aborts the old cursor chain and falls back to root on a deleted folder', async () => {
  const pending = deferred<{
    entries: (typeof entry)[];
    next_cursor: string | null;
  }>();
  api.entries
    .mockResolvedValue({ entries: [folder], next_cursor: null })
    .mockResolvedValueOnce({ entries: [folder], next_cursor: null })
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new RoomFilesError(404, 'entry_not_found'));
  const { rerender } = render(<Browser revision={0} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Folder' }));
  const folderCall = api.entries.mock.lastCall;
  expect(folderCall?.[0]).toBe(folder.entry_id);
  rerender(<Browser revision={1} />);
  expect(folderCall?.[2].aborted).toBe(true);
  pending.resolve({ entries: [entry], next_cursor: null });
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Root' }).getAttribute('aria-current')).toBe(
      'location'
    );
    expect(api.entries).toHaveBeenLastCalledWith(null, null, expect.any(AbortSignal));
  });
  expect(screen.queryByText(entry.name)).toBeNull();
});
