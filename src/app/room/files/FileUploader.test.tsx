// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileUploader } from './FileUploader';
import { testApi } from './fixtures.test.shared';
import { useRoomFilesMutations } from './useRoomFiles';

const picker = vi.hoisted(() => vi.fn<(files: File[]) => void>());
vi.mock('../../lib/hooks/useFilePicker', () => ({
  useFilePicker: (select: (files: File[]) => void, multiple?: boolean) => () => {
    if (multiple) picker.mockImplementation(select);
  },
}));

afterEach(cleanup);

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
  function Harness() {
    const changes = useRoomFilesMutations(api, refresh);
    const panelRef = useRef<HTMLElement>(null);
    const versionPicker = useRef(null);
    return (
      <section ref={panelRef}>
        <FileUploader
          api={api}
          changes={changes}
          enabled
          maxBytes={7}
          target={{ parent: 'folder' }}
          panelRef={panelRef}
          versionPicker={versionPicker}
        />
      </section>
    );
  }
  render(<Harness />);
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
