// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ACTOR, ORIGIN, ROOM_ID, status } from './fixtures.test.shared';
import { RoomFilesPanel } from './RoomFilesPanel';

const request = vi.hoisted(() => vi.fn());
const transport = { directOrigin: ORIGIN, hasDirect: true, request };
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: () => ({ pending: false, transport }),
}));

const view = (encrypted: boolean) => {
  const room = Object.assign(new EventEmitter(), {
    roomId: ROOM_ID,
    hasEncryptionStateEvent: () => encrypted,
  }) as unknown as Room;
  const mx = { getUserId: () => ACTOR } as unknown as MatrixClient;
  return (
    <MatrixClientProvider value={mx}>
      <RoomFilesPanel room={room} onClose={vi.fn()} />
    </MatrixClientProvider>
  );
};
afterEach(() => {
  cleanup();
  request.mockReset();
});

it('renders neither tabs nor write controls when live Matrix encryption is present', () => {
  render(view(true));
  expect(screen.getByRole('status').textContent).toContain('disabled in encrypted rooms');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Upload files' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('fails closed on disabled status even if a write grant is present', async () => {
  request.mockResolvedValueOnce({ ...status, enabled: false, reason: null });
  render(view(false));
  expect(await screen.findByText(/disabled in encrypted rooms/)).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it('retries availability without showing file controls until it settles', async () => {
  request
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...status, can_write: false })
    .mockResolvedValueOnce({ entries: [], next_cursor: null });
  render(view(false));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('tab', { name: 'Files' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Create folder' })).toBeNull();
});
