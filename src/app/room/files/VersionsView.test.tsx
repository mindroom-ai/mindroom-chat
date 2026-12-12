// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { FileDownloadsProvider } from './FileDownload';
import { deferred, entry, testApi, version } from './fixtures.test.shared';
import { useRoomFilesMutations } from './useRoomFiles';
import { VersionsView } from './VersionsView';

afterEach(cleanup);

it('previews the selected immutable revision and restores it as a new current version', async () => {
  const api = testApi();
  const room = { getMember: () => ({ name: 'Test reader' }) } as unknown as Room;
  const current = { ...version, version_number: 2 };
  const selected = { ...entry, current_version: current, etag: 'older-etag' };
  const restored = { ...current, version_number: 3, restored_from_version: 1 };
  const onPreview = vi.fn();
  const response = deferred<typeof entry>();
  const metadata = deferred<typeof entry>();
  api.getEntry.mockResolvedValueOnce(selected).mockReturnValueOnce(metadata.promise);
  api.versions
    .mockResolvedValueOnce({ versions: [current, version], next_cursor: null })
    .mockResolvedValue({ versions: [restored, current, version], next_cursor: null });
  api.restoreVersion.mockReturnValue(response.promise);
  function Harness() {
    const [revision, setRevision] = useState(0);
    const changes = useRoomFilesMutations(api, () => setRevision((value) => value + 1));
    return (
      <FileDownloadsProvider api={api}>
        <VersionsView
          api={api}
          room={room}
          entry={selected}
          canWrite
          revision={revision}
          changes={changes}
          onBack={vi.fn()}
          onPreview={onPreview}
        />
      </FileDownloadsProvider>
    );
  }
  render(<Harness />);
  await screen.findByRole('heading', { name: 'Version 2 · Current' });
  expect(screen.getAllByText(/Test reader/)).toHaveLength(2);
  const old = screen.getByRole('heading', { name: 'Version 1' }).closest('li')!;
  fireEvent.click(within(old).getByRole('button', { name: 'Preview' }));
  expect(onPreview).toHaveBeenCalledWith(selected, version);
  const restore = within(old).getByRole('button', { name: 'Restore as new version' });
  fireEvent.click(restore);
  fireEvent.click(restore);
  expect(api.restoreVersion).toHaveBeenCalledExactlyOnceWith(
    entry.entry_id,
    1,
    selected.etag,
    expect.any(AbortSignal)
  );
  response.resolve({ ...selected, current_version: restored });
  await screen.findByRole('heading', { name: 'Version 3' });
  expect(screen.queryByRole('heading', { name: 'Version 2 · Current' })).toBeNull();
  expect(screen.getByRole('heading', { name: 'Version 2' })).toBeTruthy();
  const restoreButtons = screen.getAllByRole('button', { name: 'Restore as new version' });
  expect(restoreButtons).toHaveLength(3);
  for (const button of restoreButtons) {
    expect(button).toHaveProperty('disabled', true);
  }

  metadata.resolve({ ...selected, current_version: restored });
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'Version 3 · Current' })).toBeTruthy()
  );
  expect(screen.getByText('Restored from version 1')).toBeTruthy();
});
