// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EventType, RoomStateEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { saveFile } from '../../native/nativeFileSave';
import { PanelFrameProvider, type PanelFrame } from '../../ui/panels/panelFrameContext';
import { DOWNLOAD_TYPE } from './api';
import {
  ACTOR,
  ORIGIN,
  ROOM_ID,
  deferred,
  entry,
  rejectOnAbort,
  status,
  trashed,
  version,
} from './fixtures.test.shared';
import { RoomFilesPanel } from './RoomFilesPanel';

const request = vi.hoisted(() => vi.fn());
const picker = vi.hoisted(() => vi.fn<(files: File[]) => void>());
const transport = { directOrigin: ORIGIN, hasDirect: true, request };
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({ pending: false, transport }),
}));
vi.mock('../../lib/hooks/useFilePicker', () => ({
  useFilePicker: (select: (files: File[]) => void, multiple?: boolean) => () => {
    if (multiple) picker.mockImplementation(select);
  },
}));
vi.mock('../../native/nativeFileSave', async (original) => ({
  ...(await original<typeof import('../../native/nativeFileSave')>()),
  saveFile: vi.fn(),
}));
vi.mock('../../ui/RoomDialogOverlay', () => import('./dialog.test.shared'));

const makeRoom = (encrypted = false) =>
  Object.assign(new EventEmitter(), {
    roomId: ROOM_ID,
    hasEncryptionStateEvent: vi.fn(() => encrypted),
    getMember: () => null,
  });
const view = (room = makeRoom()) => {
  const mx = { getUserId: () => ACTOR } as unknown as MatrixClient;
  return (
    <MatrixClientProvider value={mx}>
      <RoomFilesPanel room={room as unknown as Room} onClose={vi.fn()} />
    </MatrixClientProvider>
  );
};
const forbidden = (detail: string, code = 'write_forbidden') =>
  new MindroomServerError(detail, 403, { code, detail });
const listFiles = (...entries: (typeof entry | typeof trashed)[]) =>
  Promise.resolve({ entries, next_cursor: null });

async function confirmPurge() {
  fireEvent.click(await screen.findByRole('button', { name: 'Permanently delete' }));
  const dialog = within(screen.getByRole('dialog'));
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Permanently delete' }))
  );
}

afterEach(() => {
  cleanup();
  request.mockReset();
  picker.mockReset();
  vi.mocked(saveFile).mockClear();
  vi.unstubAllGlobals();
});

it('renders neither tabs nor write controls when live Matrix encryption is present', () => {
  render(view(makeRoom(true)));
  expect(screen.getByRole('status').textContent).toContain('disabled in encrypted rooms');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('fails closed on disabled status even if a write grant is present', async () => {
  request.mockResolvedValueOnce({ ...status, enabled: false, reason: null });
  render(view());
  expect(await screen.findByText(/disabled in encrypted rooms/)).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it('retries availability without showing file controls until it settles', async () => {
  request
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...status, can_write: false })
    .mockResolvedValueOnce({ entries: [], next_cursor: null });
  render(view());
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('tab', { name: 'Files' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Create folder' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull();
});

it('offers downloads and version history but not preview when quota is missing', async () => {
  request
    .mockResolvedValueOnce({ ...status, quota: null })
    .mockResolvedValueOnce({ entries: [entry], next_cursor: null });
  request.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/versions') ? { versions: [version], next_cursor: null } : entry)
  );
  render(view());

  expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
  expect(await screen.findByRole('heading', { name: 'Version 1 · Current' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
});

it.each(['Files', 'Versions'])(
  'returns to %s when quota disappears during preview and stays there when it returns',
  async (from) => {
    const currentVersion = { ...version, version_number: 2, mime_type: 'application/octet-stream' };
    const existing = { ...entry, name: 'archive.bin', current_version: currentVersion };
    const upload = deferred<typeof entry>();
    let currentStatus = status;
    request.mockImplementation((path: string) => {
      if (path.endsWith('/status')) return Promise.resolve(currentStatus);
      if (path.includes('/upload?')) return upload.promise;
      if (path.endsWith('/versions'))
        return Promise.resolve({ versions: [currentVersion, version], next_cursor: null });
      if (path.endsWith(`/${entry.entry_id}`)) return Promise.resolve(existing);
      return Promise.resolve({ entries: [existing], next_cursor: null });
    });
    render(view());
    await screen.findByText(existing.name);
    fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
    act(() => picker([new File(['one'], 'unrelated.txt')]));
    if (from === 'Versions') {
      fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
      const current = await screen.findByRole('heading', { name: 'Version 2 · Current' });
      fireEvent.click(within(current.closest('li')!).getByRole('button', { name: 'Preview' }));
    } else fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(
      await screen.findByText('No inline preview is available for this version.')
    ).toBeTruthy();

    currentStatus = { ...status, quota: null };
    await act(async () => upload.resolve(entry));

    if (from === 'Versions') {
      expect(
        await screen.findByRole('heading', { name: `Versions of ${existing.name}` })
      ).toBeTruthy();
    } else {
      expect(await screen.findByText(existing.name)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Upload files' })).toHaveProperty('disabled', true);
    }
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();

    currentStatus = status;
    if (from === 'Versions') {
      await screen.findByRole('heading', { name: 'Version 2 · Current' });
      fireEvent.click(screen.getByRole('button', { name: 'Restore as new version' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Create folder' }));
      const dialog = within(screen.getByRole('dialog', { name: 'Create folder' }));
      fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), {
        target: { value: 'Drafts' },
      });
      fireEvent.click(dialog.getByRole('button', { name: 'Create folder' }));
    }

    expect(await screen.findByRole('progressbar')).toBeTruthy();
    expect(await screen.findAllByRole('button', { name: 'Preview' })).toHaveLength(
      from === 'Versions' ? 2 : 1
    );
    expect(screen.queryByText('No inline preview is available for this version.')).toBeNull();
  }
);

it('lets the user dismiss the uncertain mutation notice', async () => {
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return Promise.resolve(status);
    if (path.includes('/upload?')) return Promise.reject(new Error('response lost'));
    return Promise.resolve({ entries: [entry], next_cursor: null });
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['one'], 'unrelated.txt')]));

  const message = await screen.findByText(
    'The change may have completed. Room files were refreshed. Check the result before trying again.'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(message.isConnected).toBe(false);
});

it('keeps Trash and an active download when a restore is denied and writing is revoked', async () => {
  const bytes = deferred<Response>();
  const fetchRaw = vi.fn<typeof fetch>().mockReturnValue(bytes.promise);
  vi.stubGlobal('fetch', fetchRaw);
  const detail = 'You can no longer restore files.';
  let canWrite = true;
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return Promise.resolve({ ...status, can_write: canWrite });
    if (path.endsWith('/raw-ticket'))
      return Promise.resolve({ ticket: 'fixture-ticket', expires_at: 0 });
    if (path.endsWith('/restore')) {
      canWrite = false;
      return Promise.reject(forbidden(detail));
    }
    return listFiles(path.endsWith('/trash') ? trashed : entry);
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
  await waitFor(() => expect(fetchRaw).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('tab', { name: 'Trash' }));
  const restore = await screen.findByRole('button', { name: 'Restore' });
  await act(async () => fireEvent.click(restore));

  expect(screen.getByRole('tab', { name: 'Trash', selected: true })).toBeTruthy();
  expect(screen.getByRole('heading', { name: trashed.name })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  const alert = screen.getByRole('alert');
  expect(within(alert).getByText(detail)).toBeTruthy();
  fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('alert')).toBeNull();

  expect(fetchRaw.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
  await act(async () => bytes.resolve(new Response('hello')));
  expect(saveFile).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), entry.name, DOWNLOAD_TYPE);
});

it('keeps the purge denial visible in Trash after moderation is revoked', async () => {
  const detail = 'You can no longer permanently delete this entry.';
  let canModerate = true;
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return Promise.resolve({ ...status, can_moderate: canModerate });
    if (path.includes(`/trash/${trashed.entry_id}?`)) {
      canModerate = false;
      return Promise.reject(forbidden(detail, 'purge_forbidden'));
    }
    return path.endsWith('/trash')
      ? listFiles({ ...trashed, trashed_by: '@other:example.test', can_purge: canModerate })
      : listFiles();
  });
  render(view());
  fireEvent.click(await screen.findByRole('tab', { name: 'Trash' }));
  await confirmPurge();

  expect(screen.getByRole('tab', { name: 'Trash', selected: true })).toBeTruthy();
  expect(screen.getByRole('heading', { name: trashed.name })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Permanently delete' })).toBeNull();
  expect(within(screen.getByRole('alert')).getByText(detail)).toBeTruthy();
});

it('closes a denied create dialog and keeps the panel notice after the write grant drops', async () => {
  const detail = 'You can no longer create folders.';
  const revoked = deferred<typeof status>();
  let currentStatus = Promise.resolve(status);
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return currentStatus;
    if (path.endsWith('/folders')) {
      currentStatus = revoked.promise;
      return Promise.reject(forbidden(detail));
    }
    if (path.includes(`/trash/${trashed.entry_id}?`)) {
      currentStatus = Promise.resolve(status);
      return Promise.resolve(undefined);
    }
    return path.endsWith('/trash') ? listFiles(trashed) : listFiles();
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Create folder' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Create folder' }));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Drafts' } });
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Create folder' })));
  expect(screen.queryByRole('dialog')).toBeNull();

  await act(async () => revoked.resolve({ ...status, can_write: false }));
  expect(screen.queryByRole('button', { name: 'Create folder' })).toBeNull();
  expect(within(screen.getByRole('alert')).getByText(detail)).toBeTruthy();

  // Purging an owned entry is still allowed and refreshes the status again.
  fireEvent.click(screen.getByRole('tab', { name: 'Trash' }));
  await confirmPurge();
  fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
  expect(await screen.findByRole('button', { name: 'Create folder' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('stops a batch at the first write denial and keeps the alert when the uploader is removed', async () => {
  const detail = 'You can no longer upload files.';
  const revoked = deferred<typeof status>();
  const upload = vi
    .fn<(path: string) => Promise<typeof entry>>()
    .mockRejectedValue(forbidden(detail));
  request.mockImplementation((path: string) => {
    if (path.includes('/upload?')) return upload(path);
    if (path.endsWith('/status'))
      return upload.mock.calls.length ? revoked.promise : Promise.resolve(status);
    return listFiles();
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Upload files' }));
  await act(async () => picker([new File(['one'], 'first.txt'), new File(['two'], 'second.txt')]));
  expect(upload).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/upload?name=first.txt'));

  await act(async () => revoked.resolve({ ...status, can_write: false }));
  expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull();
  expect(within(screen.getByRole('alert')).getByText(detail)).toBeTruthy();
});

it('keeps the conflict dialog closed after a denied replacement even when status cannot refresh', async () => {
  const detail = 'You can no longer replace files.';
  const refetch = deferred<typeof status>();
  const loadStatus = vi
    .fn<() => Promise<typeof status>>()
    .mockResolvedValueOnce(status)
    .mockReturnValue(refetch.promise);
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return loadStatus();
    if (path.includes('/resolve?')) return Promise.resolve(entry);
    if (path.includes(`/entries/${entry.entry_id}/upload?`))
      return Promise.reject(forbidden(detail));
    if (path.includes('/upload?'))
      return Promise.reject(
        new MindroomServerError('Name already used', 409, { code: 'name_conflict' })
      );
    return listFiles(entry);
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['hello'], entry.name)]));
  const dialog = within(await screen.findByRole('dialog', { name: 'Upload files' }));
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Replace as new version' }))
  );

  expect(loadStatus).toHaveBeenCalledTimes(2);
  expect(within(screen.getByRole('alert')).getByText(detail)).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();

  await act(async () => refetch.reject(new MindroomServerError('Unavailable', 503)));
  expect(screen.getByRole('button', { name: 'Upload files' })).toBeTruthy();
  expect(within(screen.getByRole('alert')).getByText(detail)).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('lets the user dismiss the failure of a list download', async () => {
  request
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ entries: [entry], next_cursor: null })
    .mockRejectedValueOnce(new Error('offline'));
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(`Could not download ${entry.name}.`);
  fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(saveFile).not.toHaveBeenCalled();
});

it('finishes an immutable version download while an unrelated upload refreshes the list', async () => {
  const bytes = deferred<Response>();
  const list = deferred<{ entries: (typeof entry)[]; next_cursor: null }>();
  const entries = vi
    .fn<() => typeof list.promise>()
    .mockResolvedValueOnce({ entries: [entry], next_cursor: null })
    .mockReturnValue(list.promise);
  const fetchRaw = vi.fn<typeof fetch>().mockReturnValue(bytes.promise);
  vi.stubGlobal('fetch', fetchRaw);
  request.mockImplementation((path: string) => {
    if (path.endsWith('/status')) return Promise.resolve(status);
    if (path.endsWith('/raw-ticket'))
      return Promise.resolve({ ticket: 'fixture-ticket', expires_at: 0 });
    if (path.includes('/upload?')) return Promise.resolve(entry);
    return entries();
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
  await waitFor(() => expect(fetchRaw).toHaveBeenCalledTimes(1));
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining(`/entries/${entry.entry_id}/raw-ticket`),
    expect.objectContaining({ body: JSON.stringify({ version_number: version.version_number }) })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  await act(async () => {
    picker([new File(['one'], 'unrelated.txt')]);
  });
  expect(entries).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(entry.name)).toBeNull();
  expect(fetchRaw.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

  await act(async () => {
    bytes.resolve(new Response('hello'));
    await bytes.promise;
  });
  await waitFor(() =>
    expect(saveFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: DOWNLOAD_TYPE }),
      entry.name,
      DOWNLOAD_TYPE
    )
  );
});

it.each(['close', 'encryption'])(
  'aborts a list download on %s without saving late bytes',
  async (reason) => {
    const bytes = deferred<Response>();
    const fetchRaw = vi.fn<typeof fetch>().mockReturnValue(bytes.promise);
    vi.stubGlobal('fetch', fetchRaw);
    request
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce({ entries: [entry], next_cursor: null })
      .mockResolvedValueOnce({ ticket: 'fixture-ticket', expires_at: 0 });
    const room = makeRoom();
    const { unmount } = render(view(room));
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fetchRaw).toHaveBeenCalledTimes(1));
    const signal = fetchRaw.mock.lastCall?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    if (reason === 'close') unmount();
    else {
      act(() => {
        room.hasEncryptionStateEvent.mockReturnValue(true);
        room.emit(RoomStateEvent.Events, { getType: () => EventType.RoomEncryption });
      });
      expect(screen.getByRole('status').textContent).toContain('disabled in encrypted rooms');
    }
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      bytes.resolve(new Response('hello'));
      await bytes.promise;
    });
    expect(saveFile).not.toHaveBeenCalled();
  }
);

it('keeps uploads across Preview, Versions and Trash and aborts on exit', async () => {
  const existing = {
    ...entry,
    name: 'archive.bin',
    current_version: { ...version, mime_type: 'application/octet-stream' },
  };
  const first = deferred<typeof entry>();
  const upload = vi
    .fn<(signal: AbortSignal) => Promise<typeof entry>>()
    .mockReturnValueOnce(first.promise)
    .mockImplementationOnce(rejectOnAbort);
  request.mockImplementation((path: string, { signal }: { signal: AbortSignal }) => {
    if (path.includes('/upload?')) return upload(signal);
    if (path.endsWith('/status')) return Promise.resolve(status);
    if (path.endsWith('/versions'))
      return Promise.resolve({ versions: [existing.current_version], next_cursor: null });
    if (path.endsWith(`/${entry.entry_id}`)) return Promise.resolve(existing);
    return Promise.resolve({
      entries: path.endsWith('/trash') ? [] : [existing],
      next_cursor: null,
    });
  });
  const { unmount } = render(view());
  const preview = await screen.findByRole('button', { name: 'Preview' });
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['one'], 'first.txt'), new File(['two'], 'second.txt')]));

  const firstSignal = upload.mock.calls[0]![0];
  const cancel = () => screen.getByRole('button', { name: 'Cancel upload of first.txt' });
  fireEvent.click(preview);
  expect(await screen.findByText('No inline preview is available for this version.')).toBeTruthy();
  expect(cancel()).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Versions' }));
  expect(await screen.findByRole('heading', { name: 'Versions of archive.bin' })).toBeTruthy();
  expect(cancel()).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Trash' }));
  expect(cancel()).toBeTruthy();
  expect(firstSignal.aborted).toBe(false);
  expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull();

  await act(async () => {
    first.resolve(entry);
    await first.promise;
  });
  expect(await screen.findByRole('button', { name: 'Cancel upload of second.txt' })).toBeTruthy();
  expect(upload).toHaveBeenCalledTimes(2);
  unmount();
  expect(upload.mock.calls[1]![0].aborted).toBe(true);
});

it('preserves the folder and batch while folded and defers conflicts', async () => {
  const folder = {
    ...entry,
    entry_id: 'folder',
    kind: 'folder' as const,
    name: 'Drafts',
    path: 'Drafts',
    current_version: null,
  };
  const first = deferred<typeof entry>();
  const upload = vi
    .fn<(path: string, signal: AbortSignal) => Promise<typeof entry>>()
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(
      new MindroomServerError('Name already used', 409, {
        code: 'name_conflict',
        suggested_name: 'second (1).txt',
      })
    );
  request.mockImplementation((path: string, { signal }: { signal: AbortSignal }) => {
    if (path.includes('/upload?')) return upload(path, signal);
    if (path.endsWith('/status')) return Promise.resolve(status);
    return Promise.resolve({
      entries: path.includes('parent_id=folder') ? [] : [folder],
      next_cursor: null,
    });
  });
  const panel = view();
  const frame = (layout: PanelFrame['layout']) => (
    <PanelFrameProvider value={{ label: 'Room files', layout, setLayout: vi.fn() }}>
      {panel}
    </PanelFrameProvider>
  );
  const { rerender } = render(frame('beside'));
  fireEvent.click(await screen.findByRole('button', { name: 'Drafts' }));
  await screen.findByText('This folder is empty.');
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['one'], 'first.txt'), new File(['two'], 'second.txt')]));
  rerender(frame('folded'));
  expect(upload.mock.calls[0]?.[1].aborted).toBe(false);

  await act(async () => {
    first.resolve(entry);
    await first.promise;
  });
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[1]?.[0]).toContain('/upload?name=second.txt&parent_id=folder');
  expect(screen.queryByRole('dialog')).toBeNull();

  rerender(frame('beside'));
  const dialog = await screen.findByRole('dialog', { name: 'Upload files' });
  expect(within(dialog).getByText('Suggested name: second (1).txt')).toBeTruthy();
  const breadcrumbs = screen.getByRole('navigation', { name: 'Folder path' });
  expect(
    within(breadcrumbs).getByRole('button', { name: 'Drafts', current: 'location' })
  ).toBeTruthy();
});
