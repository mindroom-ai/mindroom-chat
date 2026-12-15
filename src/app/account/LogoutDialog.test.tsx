// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FocusTrap } from 'focus-trap-react';
import { afterEach, expect, it, vi } from 'vitest';
import { ModalLayer } from '../ui/ModalLayer';
import { MEETING_CAPTURE_PENDING_EVENT } from '../lib/meetingCaptureTypes';
import { LOGOUT_DIALOG_TITLE_ID, LogoutDialog } from './LogoutDialog';
import { logoutClient, MeetingCaptureInProgress } from './lifecycle/sessionLifecycle';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('./lifecycle/initMatrix', () => ({
  createSessionRequestClient: () => ({ downloadKeysForUsers: () => Promise.resolve({}) }),
}));
vi.mock('./lifecycle/sessionLifecycle', async (original) => ({
  ...(await original<typeof import('./lifecycle/sessionLifecycle')>()),
  logoutClient: vi.fn(async () => undefined),
}));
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

it('warns about pending meeting audio only when presenting active-account logout', async () => {
  const meeting = new AbortController();
  window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, (event) => event.preventDefault(), {
    signal: meeting.signal,
  });
  const warning = 'Logging out ends meeting transcription. Unsent audio may be lost.';
  const close = vi.fn();
  try {
    const active = render(<LogoutDialog handleClose={close} />);
    await screen.findByText(warning);
    expect(screen.getByRole('button', { name: 'Logout' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalledOnce();
    active.unmount();
    render(
      <LogoutDialog
        handleClose={close}
        session={{
          sessionId: 'other',
          baseUrl: 'https://example.org',
          userId: '@other:example.org',
          deviceId: 'OTHER',
          accessToken: 'synthetic',
          lastUsedAt: 0,
        }}
      />
    );
    await screen.findByText(/Enable device verification/);
    expect(screen.queryByText(warning)).toBeNull();
  } finally {
    meeting.abort();
  }
});

it('asks again when capture starts after the logout dialog opens', async () => {
  render(<LogoutDialog handleClose={vi.fn()} />);
  const confirm = screen.getByRole('button', { name: 'Logout' });
  vi.mocked(logoutClient).mockRejectedValueOnce(new MeetingCaptureInProgress());
  fireEvent.click(confirm);
  await screen.findByText('Logging out ends meeting transcription. Unsent audio may be lost.');
  expect(logoutClient).toHaveBeenNthCalledWith(1, expect.anything(), false);
  fireEvent.click(confirm);
  expect(logoutClient).toHaveBeenNthCalledWith(2, expect.anything(), true);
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
