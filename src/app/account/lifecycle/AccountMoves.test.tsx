// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DesktopBridge,
  DesktopProfilesBridge,
  DesktopShellEvent,
} from '../../lib/desktopBridge';
import type { ProfileRow } from '../../desktop-profiles/useDesktopProfiles';
import {
  getActiveSession,
  putSession,
  removeSession,
  setActiveSession,
} from '../../matrix/session/sessions';
import { watchDesktopAccountMoves } from './AccountMoves';
import { createSessionRequestClient, logoutStoredSession } from './initMatrix';

const query = vi.hoisted(() => vi.fn());
vi.mock('./initMatrix', () => ({
  createSessionRequestClient: vi.fn(() => ({ downloadKeysForUsers: query })),
  logoutStoredSession: vi.fn(async (session: { sessionId: string }) => {
    removeSession(session.sessionId);
  }),
}));

const account = { userId: '@opal:matrix.example', baseUrl: 'https://matrix.example' };
const other = {
  userId: '@jade:matrix.example',
  baseUrl: account.baseUrl,
  deviceId: 'ACTIVE',
  accessToken: 'example',
};
const old = { ...account, deviceId: 'OLD', accessToken: 'example' };
const fresh = { ...account, deviceId: 'NEW' };
const ok = { ok: true, value: undefined } as const;

function keys(devices: string[], crossSigning = true) {
  const signatures = { [account.userId]: { 'ed25519:self': 'reported-signature' } };
  return {
    self_signing_keys: crossSigning
      ? { [account.userId]: { keys: { 'ed25519:self': 'self' } } }
      : {},
    device_keys: {
      [account.userId]: Object.fromEntries(devices.map((device) => [device, { signatures }])),
    },
  };
}

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  localStorage.clear();
  vi.clearAllMocks();
  query.mockReset();
});

function setup(patch?: Partial<ProfileRow>) {
  let row: ProfileRow = {
    id: 'studio',
    name: 'Studio',
    running: true,
    previewDataUrl: '',
    account: fresh,
    moving: { ...account, from: 'default' },
    ...patch,
  };
  let emit!: (event: DesktopShellEvent) => void;
  const bridge = {
    onShellEvent(listener: typeof emit) {
      emit = listener;
      return () => undefined;
    },
  } as DesktopBridge;
  const profiles = {
    currentId: 'default',
    list: vi.fn(async () => ({ ok: true as const, value: { profiles: [row] } })),
    reportAccount: vi.fn(async () => ok),
    finishMove: vi.fn(async () => {
      row = { ...row, moving: undefined };
      return ok;
    }),
  };
  stop = watchDesktopAccountMoves(bridge, profiles as unknown as DesktopProfilesBridge);
  return {
    ...profiles,
    emit,
    setAccount: (next: ProfileRow['account']) => {
      row = { ...row, account: next };
    },
  };
}

const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

it.each([
  ['destination is signed out', { account: undefined }],
  ['a different user signed in', { account: { ...fresh, userId: '@piper:matrix.example' } }],
  [
    'the same ID signed in on another server',
    { account: { ...fresh, baseUrl: 'https://other.example' } },
  ],
  ['the move belongs to another source', { moving: { ...account, from: 'other' } }],
])('leaves the account alone when %s', async (_description, patch) => {
  putSession(old);
  putSession(other);
  const { finishMove } = setup(patch);
  await drain();
  expect(query).not.toHaveBeenCalled();
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(finishMove).not.toHaveBeenCalled();
});

it.each([
  ['new device unverified', keys(['OLD'])],
  ['old device unverified', keys(['NEW'])],
  ['no cross-signing', keys(['OLD', 'NEW'], false)],
  ['request failure', undefined],
])('does not remove the source with %s', async (_description, response) => {
  const source = putSession(old);
  putSession(other);
  if (response) query.mockResolvedValue(response);
  else query.mockRejectedValue(new Error('Unavailable'));
  const { finishMove } = setup();
  await drain();
  expect(createSessionRequestClient).toHaveBeenCalledWith(source, 10_000);
  expect(query).toHaveBeenCalledExactlyOnceWith([source.userId]);
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(finishMove).not.toHaveBeenCalled();
});

it('waits until the source is inactive, then clears the move and never removes a re-added login', async () => {
  putSession(other);
  const source = putSession(old);
  query.mockResolvedValue(keys(['OLD', 'NEW', 'READDED']));
  const { emit, finishMove, reportAccount } = setup();
  await drain();
  expect(reportAccount).toHaveBeenCalledExactlyOnceWith({ ...account, deviceId: 'OLD' });
  expect(query).not.toHaveBeenCalled();
  putSession(other);
  await drain();
  expect(reportAccount).toHaveBeenLastCalledWith({
    userId: other.userId,
    baseUrl: other.baseUrl,
    deviceId: other.deviceId,
  });
  expect(logoutStoredSession).toHaveBeenCalledExactlyOnceWith(source, { onlyIfInactive: true });
  expect(finishMove).toHaveBeenCalledExactlyOnceWith('studio');
  putSession({ ...old, deviceId: 'READDED' }, { setActive: false });
  emit({ type: 'window-focus', focused: true });
  await drain();
  expect(logoutStoredSession).toHaveBeenCalledOnce();
  expect(finishMove).toHaveBeenCalledOnce();
  expect(getActiveSession()?.userId).toBe(other.userId);
});

it('finishes a matching move with no source and reports null when signed out', async () => {
  const { finishMove, reportAccount } = setup();
  await drain();
  expect(reportAccount).toHaveBeenCalledExactlyOnceWith(null);
  expect(query).not.toHaveBeenCalled();
  expect(finishMove).toHaveBeenCalledExactlyOnceWith('studio');
});

it('serializes checks and rechecks the destination after a key request', async () => {
  const source = putSession(old);
  putSession(other);
  let respond!: (value: ReturnType<typeof keys>) => void;
  query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = resolve;
      })
  );
  const { emit, setAccount, reportAccount } = setup();
  await drain();
  emit({ type: 'profiles-changed' });
  emit({ type: 'window-focus', focused: true });
  await drain();
  expect(query).toHaveBeenCalledOnce();
  setAccount({ ...fresh, userId: other.userId });
  setActiveSession(source.sessionId);
  await drain();
  expect(reportAccount).toHaveBeenLastCalledWith({ ...account, deviceId: 'OLD' });
  respond(keys(['OLD', 'NEW']));
  await drain();
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(query).toHaveBeenCalledOnce();
});
