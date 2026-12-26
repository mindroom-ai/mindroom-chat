// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DesktopBridge,
  DesktopProfilesBridge,
  DesktopShellEvent,
} from '../../lib/desktopBridge';
import type { ProfileRow } from '../../desktop-profiles/useDesktopProfiles';
import {
  bindDesktopMoveLogin,
  getActiveSession,
  listSessions,
  putSession,
  removeSession,
  setActiveSession,
} from '../../matrix/session/sessions';
import { getMsgDraftStorageKey, getRoomInputDraftKey } from '../../composer/roomInputDrafts';
import { watchDesktopAccountMoves } from './AccountMoves';
import { logoutStoredSession } from './initMatrix';
import { canRemoveMovedSession } from './movedSessionSafety';
import { trackSessionClient } from './sessionClientLifetime';

vi.mock('./movedSessionSafety', () => ({ canRemoveMovedSession: vi.fn() }));
vi.mock('./initMatrix', () => ({
  logoutStoredSession: vi.fn(async (session: { sessionId: string }) => {
    removeSession(session.sessionId);
  }),
}));

const checkSafety = vi.mocked(canRemoveMovedSession);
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

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  localStorage.clear();
  vi.clearAllMocks();
  checkSafety.mockReset();
});

const putSource = () => {
  const { sessionId } = putSession(old);
  const read = () => listSessions().find((session) => session.sessionId === sessionId)!;
  bindDesktopMoveLogin(read());
  return read();
};

function setup(patch?: Partial<ProfileRow>, start = true) {
  let row: ProfileRow = {
    id: 'studio',
    name: 'Studio',
    running: true,
    previewDataUrl: '',
    account: fresh,
    moving: {
      ...account,
      from: 'default',
      sourceLoginId: listSessions().find(({ userId }) => userId === old.userId)?.desktopMoveLoginId,
    },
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
  const restart = () => {
    stop?.();
    stop = watchDesktopAccountMoves(bridge, profiles as unknown as DesktopProfilesBridge);
  };
  if (start) restart();
  return {
    ...profiles,
    emit: (event: DesktopShellEvent) => emit(event),
    restart,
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
  putSource();
  putSession(other);
  const { finishMove } = setup(patch);
  await drain();
  expect(checkSafety).not.toHaveBeenCalled();
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(finishMove).not.toHaveBeenCalled();
});

it.each(['unsafe', 'request failure'])(
  'keeps the original login when the move check is %s',
  async (outcome) => {
    putSource();
    putSession(other);
    if (outcome === 'unsafe') checkSafety.mockResolvedValue(false);
    else checkSafety.mockRejectedValue(new Error('Unavailable'));
    const { finishMove } = setup();
    await drain();
    expect(checkSafety).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(old),
      fresh.deviceId
    );
    expect(logoutStoredSession).not.toHaveBeenCalled();
    expect(finishMove).not.toHaveBeenCalled();
  }
);

it('waits until the source is inactive, then clears the move and never removes a re-added login', async () => {
  putSession(other);
  const source = putSource();
  checkSafety.mockResolvedValue(true);
  const { emit, finishMove, reportAccount } = setup();
  await drain();
  expect(reportAccount).toHaveBeenCalledExactlyOnceWith({ ...account, deviceId: 'OLD' });
  expect(checkSafety).not.toHaveBeenCalled();
  putSession(other);
  await vi.waitFor(() => expect(finishMove).toHaveBeenCalledExactlyOnceWith('studio'));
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

it('keeps a move with a saved draft and can finish when only another account has a draft', async () => {
  const source = putSource();
  putSession(other);
  checkSafety.mockResolvedValue(true);
  const draftKey = (userId: string) =>
    getMsgDraftStorageKey(getRoomInputDraftKey(userId, '!room:example.org'));
  const draft = JSON.stringify([{ type: 'paragraph', children: [{ text: 'Not yet sent' }] }]);
  localStorage.setItem(draftKey(source.userId), draft);
  localStorage.setItem(draftKey(other.userId), draft);
  const { emit, finishMove } = setup();
  await drain();
  expect(listSessions()).toContainEqual(source);
  expect(localStorage.getItem(draftKey(source.userId))).toBe(draft);
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(finishMove).not.toHaveBeenCalled();

  localStorage.removeItem(draftKey(source.userId));
  emit({ type: 'window-focus', focused: true });
  await vi.waitFor(() => expect(finishMove).toHaveBeenCalledExactlyOnceWith('studio'));
  expect(logoutStoredSession).toHaveBeenCalledExactlyOnceWith(source, { onlyIfInactive: true });
});

it('rechecks for an unsent message after the crypto check', async () => {
  const source = putSource();
  putSession(other);
  const key = `unsentMessages:${source.userId}`;
  const message = JSON.stringify([
    { roomId: '!room:example.org', txnId: 'unsent', content: { body: 'Not yet sent' }, ts: 1 },
  ]);
  checkSafety.mockImplementationOnce(async () => {
    localStorage.setItem(key, message);
    return true;
  });
  const { list, finishMove } = setup();
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(localStorage.getItem(key)).toBe(message);
  expect(listSessions()).toContainEqual(source);
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(finishMove).not.toHaveBeenCalled();
});

it('finishes a matching move with no source and reports null when signed out', async () => {
  const { finishMove, reportAccount } = setup();
  await drain();
  expect(reportAccount).toHaveBeenCalledExactlyOnceWith(null);
  expect(checkSafety).not.toHaveBeenCalled();
  expect(finishMove).toHaveBeenCalledExactlyOnceWith('studio');
});

it('serializes checks and rechecks the destination after a key request', async () => {
  const source = putSource();
  putSession(other);
  let respond!: (value: boolean) => void;
  checkSafety.mockImplementationOnce(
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
  expect(checkSafety).toHaveBeenCalledOnce();
  setAccount({ ...fresh, userId: other.userId });
  setActiveSession(source.sessionId);
  await drain();
  expect(reportAccount).toHaveBeenLastCalledWith({ ...account, deviceId: 'OLD' });
  respond(true);
  await drain();
  expect(logoutStoredSession).not.toHaveBeenCalled();
  expect(checkSafety).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'does not remove a re-added source with the same device ID (restart: %s)',
  async (restart) => {
    const source = putSource();
    putSession(other);
    const controls = setup({ account: undefined }, !restart);
    if (!restart) await drain();
    removeSession(source.sessionId);
    putSession(old, { setActive: false });
    if (restart) controls.restart();
    await drain();
    expect(controls.finishMove).toHaveBeenCalledExactlyOnceWith('studio');
    controls.setAccount(fresh);
    controls.emit({ type: 'profiles-changed' });
    await drain();
    expect(checkSafety).not.toHaveBeenCalled();
    expect(logoutStoredSession).not.toHaveBeenCalled();
    expect(listSessions()).toContainEqual(expect.objectContaining(old));
  }
);

it.each([true, false])(
  'waits for the outgoing client to close before inspecting the store (safe: %s)',
  async (safe) => {
    putSession(other);
    const source = putSource();
    const outgoing = trackSessionClient(source.sessionId);
    try {
      checkSafety.mockResolvedValue(safe);
      const { finishMove } = setup();
      await drain();
      setActiveSession(listSessions().find(({ userId }) => userId === other.userId)!.sessionId);
      await drain();
      expect(checkSafety).not.toHaveBeenCalled();
      expect(logoutStoredSession).not.toHaveBeenCalled();
      outgoing.release();
      await vi.waitFor(() =>
        expect(checkSafety).toHaveBeenCalledExactlyOnceWith(source, fresh.deviceId)
      );
      if (safe) await vi.waitFor(() => expect(finishMove).toHaveBeenCalledOnce());
      expect(logoutStoredSession).toHaveBeenCalledTimes(safe ? 1 : 0);
      expect(finishMove).toHaveBeenCalledTimes(safe ? 1 : 0);
    } finally {
      outgoing.release();
    }
  }
);
