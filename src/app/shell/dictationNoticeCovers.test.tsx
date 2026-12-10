// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Overlay, OverlayCenter } from 'folds';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  CryptoEvent,
  VerificationPhase,
  VerificationRequestEvent,
  type VerificationRequest,
} from 'matrix-js-sdk/lib/crypto-api';
import { type ReactNode, useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { LogoutDialog } from '../account/LogoutDialog';
import { recoveryDialogAtom } from '../account/encryption/recoveryDialog';
import { RecoveryDialogRenderer } from '../account/encryption/RecoveryDialogRenderer';
import { logoutClient } from '../account/lifecycle/sessionLifecycle';
import { IncomingVerificationRequests } from '../account/verification/IncomingVerificationRequests';
import { DictationSendErrorNotice } from '../composer/dictation/DictationSendErrorNotice';
import {
  detachedDictationErrorAtom,
  type DetachedDictationError,
} from '../composer/roomInputDrafts';
import { IncomingPairInviteModalDialog } from '../desktop-access/IncomingPairInviteModalDialog';
import {
  declineIncomingPairInvite,
  type IncomingPairInvite,
} from '../desktop-access/macPairInvite';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({ logoutClient: vi.fn() }));
vi.mock('../account/encryption/recoveryState', () => ({
  useRecoveryState: () => ({
    kind: 'locked',
    key: { keyId: 'test-key', keyContent: {}, hasPassphrase: true },
  }),
}));
vi.mock('../desktop-access/desktopAccessController', () => ({
  useDesktopAccessSnapshot: () => ({}),
}));
vi.mock('../desktop-access/macPairInvite', () => ({
  approveIncomingPairInvite: vi.fn(),
  declineIncomingPairInvite: vi.fn(),
}));

const initialRoute = '/activity/';
const retryRoute = '/threads/';
const jumpLabel = 'Could not finish dictated message. Open All threads';
const failure: DetachedDictationError = {
  ownerKey: 'draft',
  roomName: 'Design',
  kind: 'failed',
  target: { kind: 'allThreads' },
};
const userId = '@designer:example.org';

function Address() {
  return <output aria-label="Current address">{useLocation().pathname}</output>;
}

function LocalLogoutCover() {
  const [open, setOpen] = useState(true);
  return (
    open && (
      <Overlay open>
        <OverlayCenter>
          <LogoutDialog handleClose={() => setOpen(false)} />
        </OverlayCenter>
      </Overlay>
    )
  );
}

function mount(cover: ReactNode, requestOwnUserVerification?: () => Promise<VerificationRequest>) {
  const events = Object.assign(new EventEmitter(), {
    getUserId: () => userId,
    getSafeUserId: () => userId,
    getDeviceId: () => 'DESK',
    getCrypto: () =>
      requestOwnUserVerification && {
        requestOwnUserVerification,
        getUserDeviceInfo: () => Promise.resolve(new Map()),
      },
  });
  const client = events as unknown as MatrixClient;
  const store = createStore();
  store.set(detachedDictationErrorAtom, failure);
  render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter initialEntries={[initialRoute]}>
          <ScreenSizeProvider value={ScreenSize.Mobile}>
            <Address />
            {cover}
            <DictationSendErrorNotice />
          </ScreenSizeProvider>
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  return { store, events, client };
}

const jump = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole('button', { name: jumpLabel }));
const expectRoute = (path: string) =>
  expect(screen.getByRole('status', { name: 'Current address' }).textContent).toBe(path);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('leaves a pairing invite pending when the notice is clicked', async () => {
  const incoming: IncomingPairInvite = {
    invite: {
      v: 1,
      nonce: 'test-invite',
      agent_name: 'Helper',
      agent_user_id: '@helper:example.org',
      controller: {
        user_id: '@helper:example.org',
        device_id: 'HELPER',
        ed25519: 'test-agent-key',
      },
      homeserver: 'https://matrix.example.org',
      user_id: userId,
      code: 'test-pair-code',
      cloudflare_access: false,
      requester_label: 'Design laptop',
      sas_code: '123456',
    },
    senderDeviceId: 'LAPTOP',
    senderEd25519: 'test-sender-key',
    receivedAt: 0,
  };
  vi.mocked(declineIncomingPairInvite).mockResolvedValue(undefined);
  const { store, client } = mount(
    <IncomingPairInviteModalDialog accountKey="design" incoming={incoming} onDismiss={vi.fn()} />
  );
  const dialog = screen.getByRole('dialog', { name: 'Pair Helper from Design laptop?' });

  jump(dialog);
  expect(declineIncomingPairInvite).not.toHaveBeenCalled();
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);
  expectRoute(initialRoute);

  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));
  });
  expect(declineIncomingPairInvite).toHaveBeenCalledExactlyOnceWith(client, incoming);
});

it('leaves an incoming verification pending when the notice is clicked', () => {
  const { store, events } = mount(<IncomingVerificationRequests />);
  const cancel = vi.fn(async () => undefined);
  const request = Object.assign(new EventEmitter(), {
    phase: VerificationPhase.Requested,
    pending: true,
    initiatedByMe: false,
    otherUserId: userId,
    otherDeviceId: 'PHONE',
    cancel,
  });
  act(() => {
    events.emit(CryptoEvent.VerificationRequestReceived, request);
  });
  const dialog = screen.getByRole('dialog', { name: /device verification/i });

  jump(dialog);
  expect(cancel).not.toHaveBeenCalled();
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);
  expectRoute(initialRoute);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  expect(cancel).toHaveBeenCalledOnce();
});

it('blocks a notice jump while opening and waiting for a recovery verification', async () => {
  const cancel = vi.fn(async () => undefined);
  const request = Object.assign(new EventEmitter(), {
    phase: VerificationPhase.Requested,
    pending: true,
    initiatedByMe: true,
    otherUserId: userId,
    otherDeviceId: 'PHONE',
    cancel,
  });
  let resolveRequest!: (value: VerificationRequest) => void;
  const starting = new Promise<VerificationRequest>((resolve) => {
    resolveRequest = resolve;
  });
  const { store } = mount(<RecoveryDialogRenderer />, () => starting);
  act(() => store.set(recoveryDialogAtom, 'unlock'));
  const verify = screen.getByRole('button', { name: 'Verify with another device instead' });
  fireEvent.click(verify);
  jump(screen.getByRole('dialog'));
  expect(verify.isConnected).toBe(true);
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);
  expectRoute(initialRoute);

  await act(async () => resolveRequest(request as unknown as VerificationRequest));
  const dialog = screen.getByRole('dialog', { name: /device verification/i });
  jump(dialog);
  expect(cancel).not.toHaveBeenCalled();
  expect(dialog.isConnected).toBe(true);
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);
  expectRoute(initialRoute);

  act(() => {
    request.pending = false;
    request.phase = VerificationPhase.Done;
    request.emit(VerificationRequestEvent.Change);
  });
  jump(dialog);
  expect(cancel).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  expectRoute(retryRoute);
});

it('closes the locally owned sign-out confirmation and reveals the retry composer', async () => {
  const { store } = await act(async () => mount(<LocalLogoutCover />));
  jump(screen.getByRole('dialog', { name: 'Logout' }));

  expect(logoutClient).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog', { name: 'Logout' })).toBeNull();
  expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  expectRoute(retryRoute);
});

it('keeps a pending sign-out and its notice in place', async () => {
  let rejectLogout!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => {
    rejectLogout = reject;
  });
  vi.mocked(logoutClient).mockReturnValueOnce(pending);
  const { store } = await act(async () => mount(<LocalLogoutCover />));
  const dialog = screen.getByRole('dialog', { name: 'Logout' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Logout' }));

  jump(dialog);
  expect(logoutClient).toHaveBeenCalledOnce();
  expect(dialog.isConnected).toBe(true);
  expect(store.get(detachedDictationErrorAtom)).toBe(failure);
  expectRoute(initialRoute);

  await act(async () => {
    rejectLogout(new Error('Test sign-out error'));
  });
  jump(dialog);
  expect(screen.queryByRole('dialog', { name: 'Logout' })).toBeNull();
  expectRoute(retryRoute);
});
