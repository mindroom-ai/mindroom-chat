// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileUploader } from './FileUploader';
import { testApi } from './fixtures.test.shared';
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
    <section ref={panelRef}>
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
