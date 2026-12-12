// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MatrixEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { SAVED_MESSAGES_EVENT } from '../../messages/saved/savedMessages';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { SavedList } from './SavedList';

afterEach(cleanup);

function setup(version: number, count = 1) {
  const { mx } = makeUiRoom();
  const content = {
    version,
    items: Array.from({ length: count }, (_, i) => ({
      room_id: '!missing:x',
      event_id: `$event-${i}`,
      saved_at: i,
    })),
  };
  vi.spyOn(mx, 'getAccountData').mockReturnValue(
    new MatrixEvent({ type: SAVED_MESSAGES_EVENT, content })
  );
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue(content);
  render(
    <MatrixClientProvider value={mx}>
      <MemoryRouter>
        <SavedList />
      </MemoryRouter>
    </MatrixClientProvider>
  );
  return vi.spyOn(mx, 'setAccountDataRaw');
}

it('rolls an inaccessible row back on failure, then removes it with one click', async () => {
  const put = setup(1).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(screen.getByText('No saved messages yet.')).toBeTruthy();
  await screen.findByText('Could not update Saved. Try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  expect(put).toHaveBeenLastCalledWith(SAVED_MESSAGES_EVENT, { version: 1, items: [] });
});

it('pages large lists and makes future-version items read-only', () => {
  setup(2, 30);
  expect(screen.getByRole('status').textContent).toContain('Saved is read-only');
  const rows = () => screen.getAllByRole('listitem');
  expect(rows()).toHaveLength(25);
  fireEvent.click(screen.getByRole('button', { name: 'Show more saved messages' }));
  expect(rows()).toHaveLength(30);
  expect(
    screen.getAllByRole<HTMLButtonElement>('button', { name: 'Remove' }).every((b) => b.disabled)
  ).toBe(true);
});
