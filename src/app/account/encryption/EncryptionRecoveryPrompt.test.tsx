// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { act, cleanup, render } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { RoomStateEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { tourAtom } from '../../navigation/tourState';
import { hasServerEncryptionSetup } from '../devices/serverEncryptionSetup';
import {
  EncryptionRecoveryPrompt,
  resetPromptedAccountsForTests,
} from './EncryptionRecoveryPrompt';
import {
  RECOVERY_PROMPT_SNOOZE_MS,
  isRecoveryPromptSnoozed,
  recoveryDialogAtom,
  snoozeRecoveryPrompt,
} from '../../navigation/recoveryDialog';
import { useRecoveryState, type RecoveryState } from './recoveryState';
import { recoveryPromptSnoozeStorageKey } from '../../preferences/accountStorageKeys';

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));
vi.mock('./recoveryState', () => ({ useRecoveryState: vi.fn() }));
vi.mock('../devices/serverEncryptionSetup', () => ({
  hasServerEncryptionSetup: vi.fn(),
}));

const KEY = { keyId: 'key1', keyContent: {}, hasPassphrase: true };
const LOCKED: RecoveryState = { kind: 'locked', key: KEY };
const NONE: RecoveryState = { kind: 'none' };

// Joined rooms by ID; whether each has `m.room.encryption` state.
const rooms = new Map<string, { encrypted: boolean }>();
const ENCRYPTED_ROOM = '!secret:example.org';
const PLAIN_ROOM = '!lobby:example.org';

let client: EventEmitter;

const useAccount = (userId: string, crypto: object | null = {}) => {
  client = Object.assign(new EventEmitter(), {
    getCrypto: () => crypto,
    getSafeUserId: () => userId,
    getRoom: (roomId: string) => {
      const room = rooms.get(roomId);
      return room ? { roomId, hasEncryptionStateEvent: () => room.encrypted } : null;
    },
  });
  vi.mocked(useMatrixClient).mockReturnValue(
    client as unknown as ReturnType<typeof useMatrixClient>
  );
};

const setup = (
  state: RecoveryState,
  config: ClientConfig = {},
  joined: string[] = [ENCRYPTED_ROOM],
  tourOpen = false
) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined });
  if (tourOpen) store.set(tourAtom, { level: 'quick' });
  const ui = (config: ClientConfig) => (
    <Provider store={store}>
      <ClientConfigProvider value={config}>
        <EncryptionRecoveryPrompt />
      </ClientConfigProvider>
    </Provider>
  );
  vi.mocked(useRecoveryState).mockReturnValue(state);
  const view = render(ui(config));
  return {
    store,
    show: async (next: RecoveryState) => {
      vi.mocked(useRecoveryState).mockReturnValue(next);
      view.rerender(ui(config));
      await act(async () => {});
    },
  };
};

beforeEach(() => {
  resetPromptedAccountsForTests();
  localStorage.clear();
  rooms.clear();
  rooms.set(ENCRYPTED_ROOM, { encrypted: true });
  rooms.set(PLAIN_ROOM, { encrypted: false });
  useAccount('@alice:example.org');
  vi.mocked(hasServerEncryptionSetup).mockResolvedValue(false);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('EncryptionRecoveryPrompt', () => {
  it('opens Unlock once for a locked account', async () => {
    const { store, show } = setup(LOCKED);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBe('unlock');
    store.set(recoveryDialogAtom, undefined);
    await show({ ...LOCKED });
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('opens Set up for an account without encryption', async () => {
    const { store } = setup(NONE);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBe('setup');
  });

  it('no Set up when the server says the account has encryption set up', async () => {
    vi.mocked(hasServerEncryptionSetup).mockResolvedValue(true);
    const { store } = setup(NONE);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('no Set up when the server cannot answer', async () => {
    vi.mocked(hasServerEncryptionSetup).mockRejectedValue(new Error('offline'));
    const { store } = setup(NONE);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('prompts nothing while no joined room is encrypted', async () => {
    const locked = setup(LOCKED, {}, []);
    await act(async () => {});
    expect(locked.store.get(recoveryDialogAtom)).toBeUndefined();
    cleanup();
    const none = setup(NONE, {}, [PLAIN_ROOM]);
    await act(async () => {});
    expect(none.store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
  });

  it('opens Set up once the account joins its first encrypted room', async () => {
    const { store } = setup(NONE, {}, [PLAIN_ROOM]);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
    await act(async () => store.set(allRoomsAtom, { type: 'PUT', roomId: ENCRYPTED_ROOM }));
    expect(store.get(recoveryDialogAtom)).toBe('setup');
  });

  it('opens Unlock once a joined room turns encryption on', async () => {
    const { store } = setup(LOCKED, {}, [PLAIN_ROOM]);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
    rooms.set(PLAIN_ROOM, { encrypted: true });
    await act(async () => {
      client.emit(RoomStateEvent.Events, { getType: () => 'm.room.encryption' }, {}, null);
    });
    expect(store.get(recoveryDialogAtom)).toBe('unlock');
  });

  it('never prompts for unknown or other', async () => {
    const { store, show } = setup({ kind: 'unknown' });
    await show({ kind: 'other' });
    await show({ kind: 'ready', key: KEY });
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
  });

  it('a session that was verified is not prompted when it turns locked, as during a reset', async () => {
    const { store, show } = setup({ kind: 'ready', key: KEY });
    await show(LOCKED);
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('promptAtStart false prompts nothing', async () => {
    const config = { encryptionRecovery: { promptAtStart: false } } as ClientConfig;
    const locked = setup(LOCKED, config);
    await act(async () => {});
    expect(locked.store.get(recoveryDialogAtom)).toBeUndefined();
    cleanup();
    const none = setup(NONE, config);
    await act(async () => {});
    expect(none.store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
  });

  it('encryption off by policy prompts nothing; only one of the two settings off still prompts', async () => {
    const off = { createRoom: { showEncryptionOption: false, defaultEncryption: false } };
    const locked = setup(LOCKED, off);
    await act(async () => {});
    expect(locked.store.get(recoveryDialogAtom)).toBeUndefined();
    cleanup();
    const none = setup(NONE, off);
    await act(async () => {});
    expect(none.store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
    for (const createRoom of [
      { showEncryptionOption: false, defaultEncryption: true },
      { showEncryptionOption: true, defaultEncryption: false },
    ]) {
      for (const [state, dialog] of [
        [LOCKED, 'unlock'],
        [NONE, 'setup'],
      ] as const) {
        cleanup();
        resetPromptedAccountsForTests();
        const oneOff = setup(state, { createRoom });
        await act(async () => {});
        expect(oneOff.store.get(recoveryDialogAtom)).toBe(dialog);
      }
    }
  });

  it('does nothing without crypto', async () => {
    useAccount('@alice:example.org', null);
    const { store } = setup(LOCKED);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('never overrides a dialog that is already open', async () => {
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ENCRYPTED_ROOM] });
    store.set(recoveryDialogAtom, 'change');
    vi.mocked(useRecoveryState).mockReturnValue(LOCKED);
    render(
      <Provider store={store}>
        <ClientConfigProvider value={{}}>
          <EncryptionRecoveryPrompt />
        </ClientConfigProvider>
      </Provider>
    );
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBe('change');
  });

  it('none then locked while the server check is pending opens Unlock', async () => {
    let answer: (hasSetup: boolean) => void = () => {};
    vi.mocked(hasServerEncryptionSetup).mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const { store, show } = setup(NONE);
    await show(LOCKED);
    expect(store.get(recoveryDialogAtom)).toBe('unlock');
    store.set(recoveryDialogAtom, undefined);
    answer(false);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('a dialog closed while the server check is pending keeps Set up from opening after it', async () => {
    let answer: (hasSetup: boolean) => void = () => {};
    vi.mocked(hasServerEncryptionSetup).mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const { store } = setup(NONE);
    await act(async () => {});
    // Set up opened from the welcome page and closed with Not now before the check answers.
    snoozeRecoveryPrompt('@alice:example.org');
    answer(false);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('leaving the last encrypted room while the server check is pending leaves the account unprompted', async () => {
    let answer: (hasSetup: boolean) => void = () => {};
    vi.mocked(hasServerEncryptionSetup).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const { store } = setup(NONE);
    await act(async () => store.set(allRoomsAtom, { type: 'DELETE', roomId: ENCRYPTED_ROOM }));
    answer(false);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
    await act(async () => store.set(allRoomsAtom, { type: 'PUT', roomId: ENCRYPTED_ROOM }));
    expect(store.get(recoveryDialogAtom)).toBe('setup');
    expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(2);
  });

  it('a settled server check that says encryption is set up does not prompt again when the state returns to none', async () => {
    vi.mocked(hasServerEncryptionSetup).mockResolvedValue(true);
    const { store, show } = setup(NONE);
    await act(async () => {});
    await show({ kind: 'other' });
    await show(NONE);
    expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(1);
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });

  it('after Not now, later starts prompt nothing until the snooze ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    snoozeRecoveryPrompt('@alice:example.org');
    const locked = setup(LOCKED);
    await act(async () => {});
    expect(locked.store.get(recoveryDialogAtom)).toBeUndefined();
    cleanup();
    const none = setup(NONE);
    await act(async () => {});
    expect(none.store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
    cleanup();
    useAccount('@bob:example.org');
    const other = setup(LOCKED);
    await act(async () => {});
    expect(other.store.get(recoveryDialogAtom)).toBe('unlock');
    cleanup();
    useAccount('@alice:example.org');
    vi.setSystemTime(Date.now() + RECOVERY_PROMPT_SNOOZE_MS + 1);
    const later = setup(LOCKED);
    await act(async () => {});
    expect(later.store.get(recoveryDialogAtom)).toBe('unlock');
  });

  it('a verified session ends the snooze', async () => {
    snoozeRecoveryPrompt('@alice:example.org');
    setup({ kind: 'ready', key: KEY });
    await act(async () => {});
    expect(isRecoveryPromptSnoozed('@alice:example.org')).toBe(false);
  });

  it('a snooze that ends further away than a week, from a clock set ahead, is ignored', () => {
    localStorage.setItem(
      recoveryPromptSnoozeStorageKey('@alice:example.org'),
      String(Date.now() + 2 * RECOVERY_PROMPT_SNOOZE_MS)
    );
    expect(isRecoveryPromptSnoozed('@alice:example.org')).toBe(false);
  });

  it('holds Unlock back while the tour is open, and opens it when the tour closes', async () => {
    const { store } = setup(LOCKED, {}, [ENCRYPTED_ROOM], true);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();

    await act(async () => store.set(tourAtom, undefined));
    expect(store.get(recoveryDialogAtom)).toBe('unlock');
  });

  it('asks the server nothing while the tour is open, and opens Set up when the tour closes', async () => {
    const { store } = setup(NONE, {}, [ENCRYPTED_ROOM], true);
    await act(async () => {});
    expect(hasServerEncryptionSetup).not.toHaveBeenCalled();
    expect(store.get(recoveryDialogAtom)).toBeUndefined();

    await act(async () => store.set(tourAtom, undefined));
    expect(store.get(recoveryDialogAtom)).toBe('setup');
    expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(1);
  });

  it('the tour opened while the server check is pending holds Set up back until it closes', async () => {
    let answer: (hasSetup: boolean) => void = () => {};
    vi.mocked(hasServerEncryptionSetup).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const { store } = setup(NONE);
    await act(async () => store.set(tourAtom, { level: 'full' }));
    answer(false);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBeUndefined();

    // The account was not counted as prompted: the server is asked again.
    await act(async () => store.set(tourAtom, undefined));
    expect(store.get(recoveryDialogAtom)).toBe('setup');
    expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['answers', (answer: (hasSetup: boolean) => void) => answer(false)],
    ['fails', (_answer: unknown, fail: (error: Error) => void) => fail(new Error('offline'))],
  ] as const)(
    'a server check that %s as the tour opens, before the prompt has seen it open, waits for the tour too',
    async (_how, settleCheck) => {
      let answer: (hasSetup: boolean) => void = () => {};
      let fail: (error: Error) => void = () => {};
      vi.mocked(hasServerEncryptionSetup).mockReturnValueOnce(
        new Promise<boolean>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        })
      );
      const { store } = setup(NONE);
      await act(async () => {
        store.set(tourAtom, { level: 'full' });
        settleCheck(answer, fail);
      });
      expect(store.get(recoveryDialogAtom)).toBeUndefined();

      await act(async () => store.set(tourAtom, undefined));
      expect(store.get(recoveryDialogAtom)).toBe('setup');
      expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(2);
    }
  );

  it('a dialog that opened before the tour stays as it is, and is not opened again after it', async () => {
    const { store } = setup(NONE);
    await act(async () => {});
    expect(store.get(recoveryDialogAtom)).toBe('setup');

    await act(async () => store.set(tourAtom, { level: 'quick' }));
    expect(store.get(recoveryDialogAtom)).toBe('setup');

    store.set(recoveryDialogAtom, undefined);
    await act(async () => store.set(tourAtom, undefined));
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
    expect(hasServerEncryptionSetup).toHaveBeenCalledTimes(1);
  });

  it('another account is prompted once; the first is not prompted again', async () => {
    const { store, show } = setup(LOCKED);
    await act(async () => {});
    store.set(recoveryDialogAtom, undefined);
    useAccount('@bob:example.org');
    await show({ ...LOCKED });
    expect(store.get(recoveryDialogAtom)).toBe('unlock');
    store.set(recoveryDialogAtom, undefined);
    useAccount('@alice:example.org');
    await show({ ...LOCKED });
    expect(store.get(recoveryDialogAtom)).toBeUndefined();
  });
});
