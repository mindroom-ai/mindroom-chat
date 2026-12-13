// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { JoinRule, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomAccessControl } from './RoomAccessControl';

const mx = {
  getRoom: vi.fn(() => null),
  getRooms: vi.fn(() => []),
  getUserId: vi.fn(() => '@me:example.org'),
  on: vi.fn(),
  removeListener: vi.fn(),
} as unknown as MatrixClient;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('focuses the request message, wraps Tab inside the dialog, and restores focus on close', async () => {
  render(
    <MatrixClientProvider value={mx}>
      <RoomAccessControl
        roomIdOrAlias="!private:example.org"
        roomName="Private room"
        joinRule={JoinRule.Knock}
      >
        {(access) => (
          <button type="button" onClick={access.activate}>
            Request to join
          </button>
        )}
      </RoomAccessControl>
      <button type="button">Outside</button>
    </MatrixClientProvider>
  );
  const trigger = screen.getByRole('button', { name: 'Request to join' });
  trigger.focus();
  fireEvent.click(trigger);

  const dialog = within(screen.getByRole('dialog', { name: 'Request to join Private room' }));
  const message = dialog.getByRole('textbox', { name: 'Message (optional)' });
  const first = dialog.getByRole('button', { name: 'Close' });
  const last = dialog.getByRole('button', { name: 'Send request' });
  await waitFor(() => expect(document.activeElement).toBe(message));

  last.focus();
  expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(last);

  fireEvent.click(first);
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
