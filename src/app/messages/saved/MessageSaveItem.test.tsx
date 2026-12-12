// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { MessageSaveItem } from './MessageSaveItem';
import { SavedIndicator } from './SavedIndicator';
import { Indicator } from './SavedIndicator.css';

afterEach(cleanup);

it('shows a failed save in the menu, then toggles the same bookmark and its zero-height indicator', async () => {
  const { mx, room } = makeUiRoom();
  const reference = { room_id: room.roomId, event_id: '$saved' };
  const onClose = vi.fn();
  const read = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ version: 1, items: [] });
  vi.spyOn(mx, 'setAccountDataRaw')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({});
  render(
    <MatrixClientProvider value={mx}>
      <MessageSaveItem reference={reference} onClose={onClose} />
      <SavedIndicator eventId={reference.event_id} />
    </MatrixClientProvider>
  );
  const indicator = () => screen.queryByRole('img', { name: 'Saved for later' });
  expect(indicator()).toBeNull();
  fireEvent.click(screen.getByText('Save for later'));
  expect(indicator()).toBeTruthy();
  await screen.findByText('Could not update Saved. Try again.');
  expect(indicator()).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Save for later'));
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(indicator()?.parentElement?.classList.contains(Indicator)).toBe(true);
  read.mockResolvedValue({ version: 1, items: [{ ...reference, saved_at: 1 }] });
  fireEvent.click(screen.getByText('Remove from Saved'));
  expect(indicator()).toBeNull();
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
});
