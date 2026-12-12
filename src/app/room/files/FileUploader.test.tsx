// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileUploader } from './FileUploader';
import { deferred, entry, testApi } from './fixtures.test.shared';
import { RoomFilesError } from './types';
import { useRoomFilesMutations } from './useRoomFiles';

const picker = vi.hoisted(() => vi.fn<(files: File[]) => void>());
vi.mock('../../lib/hooks/useFilePicker', () => ({
  useFilePicker: (select: (files: File[]) => void, multiple?: boolean) => () => {
    if (multiple) picker.mockImplementation(select);
  },
}));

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
      <FileUploader
        api={api}
        changes={changes}
        enabled
        browsing
        maxBytes={7}
        target={{ parent: 'folder' }}
        panelRef={panelRef}
        versionPicker={versionPicker}
      />
    </section>
  );
}

it('prechecks size, shows a cancel button while uploading and reconciles without retrying', async () => {
  const api = testApi();
  const refresh = vi.fn();
  api.upload.mockImplementation(
    (_file, _name, _parent, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('cancelled', 'AbortError')),
          { once: true }
        );
      })
  );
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

it('rejects additional drops visibly while busy or blocked by a stale etag', async () => {
  const api = testApi();
  const pending = deferred<typeof entry>();
  api.upload.mockReturnValueOnce(pending.promise);
  render(<Harness api={api} refresh={vi.fn()} />);
  const zone = screen.getByRole('region', { name: 'Room files' });
  const drop = (name: string, accepting: boolean) => {
    const dataTransfer = { types: ['Files'], files: [new File(['hello'], name)] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(Boolean(screen.queryByText('Drop files to upload'))).toBe(accepting);
    const event = createEvent.drop(zone, { dataTransfer });
    fireEvent(zone, event);
    expect(event.defaultPrevented).toBe(true);
  };

  drop('first.txt', true);
  expect(screen.getByRole('button', { name: 'Cancel upload of first.txt' })).toBeTruthy();
  drop('second.txt', false);
  expect(screen.getByRole('alert').textContent).toContain('Files were not added.');

  await act(async () => {
    pending.reject(new RoomFilesError(409, 'stale_etag'));
    await pending.promise.catch(() => undefined);
  });
  expect(screen.queryByRole('button', { name: 'Cancel upload of first.txt' })).toBeNull();
  drop('third.txt', false);
  expect(api.upload).toHaveBeenCalledTimes(1);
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
