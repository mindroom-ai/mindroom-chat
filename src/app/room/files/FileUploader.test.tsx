// @vitest-environment jsdom
import { useRef } from 'react';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileUploader } from './FileUploader';
import { deferred, entry, rejectOnAbort, testApi } from './fixtures.test.shared';
import { RoomFilesError } from './types';
import { useRoomFilesMutations } from './useRoomFiles';

const picker = vi.hoisted(() => vi.fn<(files: File[]) => void>());
vi.mock('../../lib/hooks/useFilePicker', () => ({
  useFilePicker: (select: (files: File[]) => void, multiple?: boolean) => () => {
    if (multiple) picker.mockImplementation(select);
  },
}));
vi.mock('../../ui/RoomDialogOverlay', () => import('./dialog.test.shared'));

afterEach(() => {
  cleanup();
  picker.mockReset();
});

function Harness({ api, refresh }: { api: ReturnType<typeof testApi>; refresh: () => void }) {
  const changes = useRoomFilesMutations(api, refresh);
  const panelRef = useRef<HTMLElement>(null);
  const versionPicker = useRef(null);
  return (
    <section ref={panelRef} aria-label="Room files">
      {changes.notice?.kind === 'uncertain' && (
        <p role="alert">
          {
            'The change may have completed. Room files were refreshed. Check the result before trying again.'
          }
        </p>
      )}
      <FileUploader
        api={api}
        changes={changes}
        enabled
        browsing
        maxBytes={7}
        parent="folder"
        panelRef={panelRef}
        versionPicker={versionPicker}
      />
    </section>
  );
}

it('prechecks size, shows a cancel button while uploading and reconciles without retrying', async () => {
  const api = testApi();
  const refresh = vi.fn();
  api.upload.mockImplementation((_file, _name, _parent, signal) => rejectOnAbort(signal));
  render(<Harness api={api} refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  const small = new File(['hello'], 'small.txt');
  const large = new File(['too long'], 'large.txt');
  act(() => {
    picker([large, small]);
  });
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    expect.stringContaining('large.txt exceeds')
  );
  expect(api.upload).toHaveBeenCalledExactlyOnceWith(
    small,
    'small.txt',
    'folder',
    expect.any(AbortSignal)
  );
  fireEvent.click(screen.getByRole('button', { name: 'Cancel upload of small.txt' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(api.upload.mock.lastCall?.[3].aborted).toBe(true);
  expect(screen.queryByRole('button', { name: 'Cancel upload of small.txt' })).toBeNull();
});

function drop(zone: HTMLElement, name: string, accepting: boolean) {
  const dataTransfer = { types: ['Files'], files: [new File(['hello'], name)] };
  fireEvent.dragEnter(zone, { dataTransfer });
  expect(Boolean(screen.queryByText('Drop files to upload'))).toBe(accepting);
  const event = createEvent.drop(zone, { dataTransfer });
  fireEvent(zone, event);
  expect(event.defaultPrevented).toBe(true);
}

it('rejects additional drops visibly while busy', async () => {
  const api = testApi();
  const pending = deferred<typeof entry>();
  api.upload.mockReturnValueOnce(pending.promise);
  render(<Harness api={api} refresh={vi.fn()} />);
  const zone = screen.getByRole('region', { name: 'Room files' });
  drop(zone, 'first.txt', true);
  expect(screen.getByRole('button', { name: 'Cancel upload of first.txt' })).toBeTruthy();
  drop(zone, 'second.txt', false);
  expect(screen.getByRole('alert').textContent).toContain('Files were not added.');
  expect(api.upload).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve(entry));
});

it('shows drop-blocked feedback when a stale etag is the only upload blocker', async () => {
  const api = testApi();
  api.upload.mockRejectedValueOnce(new RoomFilesError(409, 'stale_etag'));
  render(<Harness api={api} refresh={vi.fn()} />);
  const zone = screen.getByRole('region', { name: 'Room files' });
  drop(zone, 'first.txt', true);
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Cancel upload of first.txt' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Upload files' })).toHaveProperty('disabled', true);
  });
  expect(screen.queryByRole('alert')).toBeNull();
  drop(zone, 'second.txt', false);
  expect(screen.getByRole('alert').textContent).toContain('Files were not added.');
  expect(api.upload).toHaveBeenCalledTimes(1);
});

it('resets the rename field when cancelling the first of two same-name conflicts', async () => {
  const api = testApi();
  api.upload
    .mockRejectedValueOnce(
      new RoomFilesError(409, 'name_conflict', undefined, { suggested_name: 'notes (1).txt' })
    )
    .mockRejectedValueOnce(new RoomFilesError(409, 'name_conflict'));
  render(<Harness api={api} refresh={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['one'], 'notes.txt'), new File(['two'], 'notes.txt')]));

  const first = within(await screen.findByRole('dialog', { name: 'Upload files' }));
  expect(api.upload).toHaveBeenCalledTimes(2);
  const name = first.getByRole('textbox', { name: 'Name' });
  expect(name).toHaveProperty('value', 'notes (1).txt');
  fireEvent.change(name, { target: { value: 'discarded.txt' } });
  expect(name).toHaveProperty('value', 'discarded.txt');
  fireEvent.click(first.getByRole('button', { name: 'Cancel' }));

  const second = within(screen.getByRole('dialog', { name: 'Upload files' }));
  expect(second.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'notes.txt');
});

it('keeps the original file available to rename when the conflicting entry is a folder', async () => {
  const api = testApi();
  api.upload.mockRejectedValueOnce(
    new RoomFilesError(409, 'name_conflict', undefined, { suggested_name: 'notes (1).txt' })
  );
  api.getEntry.mockResolvedValue({ ...entry, entry_id: 'folder', path: 'Drafts', kind: 'folder' });
  api.resolve.mockResolvedValue({ ...entry, kind: 'folder', parent_id: 'folder' });
  render(<Harness api={api} refresh={vi.fn()} />);
  const file = new File(['hello'], 'notes.txt');
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  act(() => picker([file]));

  const dialog = () => screen.findByRole('dialog', { name: 'Upload files' });
  fireEvent.click(within(await dialog()).getByRole('button', { name: 'Replace as new version' }));
  const recovery = within(await dialog());
  expect(recovery.getByRole('button', { name: 'Replace as new version' })).toHaveProperty(
    'disabled',
    true
  );
  expect(api.resolve).toHaveBeenCalledExactlyOnceWith('Drafts/notes.txt', expect.any(AbortSignal));
  expect(api.uploadVersion).not.toHaveBeenCalled();
  expect(recovery.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'notes (1).txt');
  fireEvent.click(recovery.getByRole('button', { name: 'Rename' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.upload).toHaveBeenCalledTimes(2);
  expect(api.upload).toHaveBeenLastCalledWith(
    file,
    'notes (1).txt',
    'folder',
    expect.any(AbortSignal)
  );
});

it('does not reopen the conflict after cancelling a replacement with an uncertain outcome', async () => {
  const api = testApi();
  const refresh = vi.fn();
  api.upload.mockRejectedValueOnce(new RoomFilesError(409, 'name_conflict'));
  api.getEntry.mockResolvedValue({ ...entry, entry_id: 'folder', path: 'Drafts', kind: 'folder' });
  api.resolve.mockResolvedValue({ ...entry, parent_id: 'folder' });
  api.uploadVersion.mockImplementation((_id, _etag, _file, signal) => rejectOnAbort(signal));
  render(<Harness api={api} refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  act(() => picker([new File(['hello'], 'notes.txt')]));

  const dialog = await screen.findByRole('dialog', { name: 'Upload files' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Replace as new version' }));
  await waitFor(() => expect(api.uploadVersion).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel upload of notes.txt' }));

  expect(
    await screen.findByText(
      'The change may have completed. Room files were refreshed. Check the result before trying again.'
    )
  ).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.uploadVersion.mock.lastCall?.[3].aborted).toBe(true);
  expect(api.uploadVersion).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it.each([
  [1, undefined],
  [3, '2 remaining files were not uploaded.'],
] as const)(
  'reports skipped files only when cancelling leaves files in a %i-file batch',
  async (count, skippedMessage) => {
    const api = testApi();
    api.upload.mockImplementationOnce((_file, _name, _parent, signal) => rejectOnAbort(signal));
    render(<Harness api={api} refresh={vi.fn()} />);
    const first = new File(['one'], 'first.txt');
    const rest = Array.from(
      { length: count - 1 },
      (_, index) => new File(['more'], `next-${index}.txt`)
    );
    fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
    act(() => picker([first, ...rest]));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload of first.txt' }));

    expect(
      await screen.findByText(
        'The change may have completed. Room files were refreshed. Check the result before trying again.'
      )
    ).toBeTruthy();
    expect(api.upload).toHaveBeenCalledExactlyOnceWith(
      first,
      first.name,
      'folder',
      expect.any(AbortSignal)
    );
    if (skippedMessage) expect(screen.getByText(skippedMessage)).toBeTruthy();
    else expect(screen.queryByText(/remaining files?/)).toBeNull();
  }
);

it('reports the skipped file and keeps the notice when the first upload outcome is uncertain', async () => {
  const api = testApi();
  api.upload.mockRejectedValueOnce(new RoomFilesError(0)).mockResolvedValueOnce(entry);
  render(<Harness api={api} refresh={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  const first = new File(['one'], 'first.txt');
  const second = new File(['two'], 'second.txt');

  await act(async () => {
    picker([first, second]);
  });

  expect(api.upload).toHaveBeenCalledExactlyOnceWith(
    first,
    first.name,
    'folder',
    expect.any(AbortSignal)
  );
  expect(
    screen.getByText(
      'The change may have completed. Room files were refreshed. Check the result before trying again.'
    )
  ).toBeTruthy();
  expect(screen.getByText('1 remaining file was not uploaded.')).toBeTruthy();
});

it.each([
  [403, 'encrypted_room'],
  [503, 'encryption_state_unavailable'],
  [403, 'not_joined'],
] as const)(
  'stops a two-file batch on %s/%s even while still mounted',
  async (httpStatus, code) => {
    const api = testApi();
    const refresh = vi.fn();
    api.upload.mockRejectedValueOnce(new RoomFilesError(httpStatus, code));
    render(<Harness api={api} refresh={refresh} />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
    const first = new File(['one'], 'first.txt');
    const second = new File(['two'], 'second.txt');
    await act(async () => {
      picker([first, second]);
    });
    expect(api.upload).toHaveBeenCalledExactlyOnceWith(
      first,
      first.name,
      'folder',
      expect.any(AbortSignal)
    );
    expect(refresh).not.toHaveBeenCalled();
  }
);
