// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FocusTrap } from 'focus-trap-react';
import { afterEach, expect, it, vi } from 'vitest';
import { ModalLayer } from '../ui/ModalLayer';
import { LOGOUT_DIALOG_TITLE_ID, LogoutDialog } from './LogoutDialog';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getCrypto: () => undefined,
    getUserId: () => '@me:example.org',
    getDeviceId: () => 'EXAMPLE',
  }),
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('focuses the dialog and only offers the explicit actions', async () => {
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const close = vi.fn();
  render(
    <ModalLayer aria-labelledby={LOGOUT_DIALOG_TITLE_ID} onClose={close}>
      <LogoutDialog inModalLayer handleClose={close} />
    </ModalLayer>
  );
  const dialog = screen.getByRole('dialog', { name: 'Logout' });
  const actions = within(dialog);
  const cancel = actions.getByRole('button', { name: 'Cancel' });
  const confirm = actions.getByRole('button', { name: 'Logout' });
  expect(actions.getAllByRole('button')).toEqual([confirm, cancel]);
  await waitFor(() => expect(document.activeElement).toBe(dialog));
  fireEvent.click(cancel);
  expect(close).toHaveBeenCalledOnce();
});

function LegacyLogout() {
  const [open, setOpen] = useState(true);
  const close = () => setOpen(false);
  return (
    <>
      <button type="button">Outside</button>
      {open && (
        <FocusTrap
          focusTrapOptions={{
            clickOutsideDeactivates: true,
            onDeactivate: close,
            tabbableOptions: { displayCheck: 'none' },
          }}
        >
          <LogoutDialog handleClose={close} />
        </FocusTrap>
      )}
    </>
  );
}

it.each(['Escape', 'outside click'])('dismisses a legacy FocusTrap logout on %s', (via) => {
  render(<LegacyLogout />);
  const dialog = screen.getByRole('dialog', { name: 'Logout' });
  fireEvent.mouseDown(dialog);
  expect(screen.getByRole('dialog', { name: 'Logout' })).toBe(dialog);

  if (via === 'Escape') {
    fireEvent.keyDown(dialog, { key: 'Escape' });
  } else {
    // FocusTrap handles outside clicks on the initial mousedown.
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Outside' }));
  }

  expect(screen.queryByRole('dialog', { name: 'Logout' })).toBeNull();
});
