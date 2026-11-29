// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { createStore } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import {
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  sidebarFoldsCacheStorageKey,
  sidebarFoldsPendingStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  SIDEBAR_FOLDS_EVENT_TYPE as EVENT,
  STATIC_SIDEBAR_FOLD_DEFAULTS,
  THREAD_NAV_CATEGORY_ID as THREADS,
  loadPendingSidebarFolds,
  savePendingSidebarFolds,
  saveSidebarFoldsCache,
  sidebarFoldsAccountAtom,
} from '../../preferences/roamingSidebarFolds';
import {
  clearClosedNavCategoriesStore,
  makeClosedNavCategoriesAtom,
} from '../../ui/nav/closedNavCategories';
import { putSession, removeSession } from '../session/sessions';
import { bindSidebarFolds } from './useBindSidebarFolds';

const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const WORK = 'home|space|!work';
const ROOMS = 'home|room';
const CLOSED_KEY = legacyClosedNavCategoriesStorageKey(ALICE);
const INIT_KEY = legacyInitializedNavCategoriesStorageKey(ALICE);
const content = (folds: Record<string, boolean>) => ({ version: 1, folds });
const debounce = (ms = 200) => vi.advanceTimersByTimeAsync(ms);
const stops: (() => void)[] = [];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  localStorage.clear();
});

const login = (userId = ALICE, deviceId = 'A', cached = false) => {
  const emitter = new EventEmitter();
  let state: SyncState = SyncState.Prepared;
  let data = { fromCache: cached };
  let held: Record<string, unknown> | undefined;
  const receive = (next: Record<string, unknown>) => {
    held = next;
    emitter.emit(ClientEvent.AccountData, { getType: () => EVENT, getContent: () => next });
  };
  const write = vi.fn((_type: string, next: Record<string, unknown>) => {
    receive(next);
    return Promise.resolve();
  });
  const mx = {
    getUserId: () => userId,
    getDeviceId: () => deviceId,
    getAccountData: () => (held ? { getContent: () => held } : undefined),
    getSyncState: () => state,
    getSyncStateData: () => data,
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    setAccountData: write,
  } as unknown as MatrixClient;
  return {
    receive,
    write,
    sync(next: SyncState = SyncState.Syncing) {
      const previous = state;
      state = next;
      data = { fromCache: false };
      emitter.emit(ClientEvent.Sync, next, previous, data);
    },
    open(store = createStore()) {
      const stop = bindSidebarFolds(mx, store);
      stops.push(stop);
      const categories = makeClosedNavCategoriesAtom(userId, STATIC_SIDEBAR_FOLD_DEFAULTS, false);
      return {
        store,
        stop,
        closed: (id: string) => store.get(categories).has(id),
        toggle: (id: string, closed: boolean) =>
          store.set(categories, { type: closed ? 'PUT' : 'DELETE', categoryId: id }),
        defaults: (...ids: string[]) =>
          store.set(categories, { type: 'INIT_CLOSED', categoryIds: ids }),
      };
    },
  };
};

it.each(['before', 'after'])(
  'honors an expanded fold from another device %s Home defaults register',
  async (order) => {
    const a = login();
    const first = a.open();
    first.defaults(WORK);
    first.toggle(WORK, false);
    await debounce();
    expect(a.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({ [WORK]: false }));

    const sent = a.write.mock.calls[0]?.[1];
    if (!sent) throw new Error('No account data to deliver to the second device');
    const b = login(ALICE, 'B', true);
    const second = b.open();
    if (order === 'before') b.receive(sent);
    second.defaults(WORK);
    expect(second.closed(WORK)).toBe(order === 'after');
    if (order === 'after') b.receive(sent);
    b.sync();
    await debounce();
    expect(second.closed(WORK)).toBe(false);
    expect(b.write).not.toHaveBeenCalled();
    expect(loadPendingSidebarFolds(ALICE, 'B')).toEqual({});
  }
);

it('debounces and serializes writes through an unrelated echo', async () => {
  const client = login();
  const first = deferred();
  client.receive({ ...content({ [WORK]: false }), extension: 'kept' });
  client.write.mockImplementationOnce(() => first.promise);
  const sidebar = client.open();
  sidebar.toggle(WORK, true);
  await debounce(150);
  sidebar.toggle(ROOMS, true);
  await debounce(199);
  expect(client.write).not.toHaveBeenCalled();
  await debounce(1);
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, {
    ...content({ [WORK]: true, [ROOMS]: true }),
    extension: 'kept',
  });

  sidebar.toggle(WORK, false);
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);
  // The SDK's first write can finish on this account-data event from another device.
  client.receive({ ...content({ [WORK]: false, [ROOMS]: true, other: true }), extension: 'kept' });
  first.resolve();
  await debounce(0);
  expect(client.write).toHaveBeenNthCalledWith(2, EVENT, {
    ...content({ [WORK]: false, [ROOMS]: true, other: true }),
    extension: 'kept',
  });
  expect(sidebar.closed(WORK)).toBe(false);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
});

it('restores offline edits on reload and retries only on reconnect', async () => {
  saveSidebarFoldsCache(ALICE, { [ROOMS]: true });
  savePendingSidebarFolds(BOB, 'B', { [WORK]: true });
  putSession({ baseUrl: 'https://example.org', userId: BOB, deviceId: 'B', accessToken: 't' });
  savePendingSidebarFolds(ALICE, 'old', { [WORK]: true });
  const offline = login(ALICE, 'A', true);
  const first = offline.open();
  expect(first.closed(ROOMS)).toBe(true);
  first.toggle(ROOMS, false);
  first.stop();
  expect(loadPendingSidebarFolds(ALICE, 'old')).toEqual({});
  expect(loadPendingSidebarFolds(BOB, 'B')).toEqual({ [WORK]: true });

  const client = login(ALICE, 'A', true);
  const reloaded = client.open();
  expect(reloaded.closed(ROOMS)).toBe(false);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [ROOMS]: false });
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  client.write.mockRejectedValueOnce(new Error('connection lost'));
  client.receive(content({ [ROOMS]: true }));
  client.sync();
  await debounce(1000);
  expect(client.write).toHaveBeenCalledTimes(1);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [ROOMS]: false });
  client.sync(SyncState.Reconnecting);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenNthCalledWith(2, EVENT, content({ [ROOMS]: false }));
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
});

it('migrates missing legacy choices after Home registers its defaults', async () => {
  const garden = 'home|space|!garden';
  localStorage.setItem(CLOSED_KEY, JSON.stringify([WORK, ROOMS]));
  localStorage.setItem(INIT_KEY, JSON.stringify([WORK, garden, THREADS, ROOMS]));
  const client = login(ALICE, 'A', true);
  const sidebar = client.open();
  client.receive(content({ [ROOMS]: false }));
  client.sync();
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(CLOSED_KEY)).toBe(JSON.stringify([WORK, ROOMS]));
  client.write.mockRejectedValueOnce(new Error('connection lost'));
  sidebar.defaults(WORK, garden);
  await debounce();
  expect(localStorage.getItem(INIT_KEY)).not.toBeNull();
  client.sync(SyncState.Reconnecting);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenNthCalledWith(
    2,
    EVENT,
    content({ [ROOMS]: false, [garden]: false, [THREADS]: false })
  );
  expect([WORK, garden, THREADS, ROOMS].map(sidebar.closed)).toEqual([true, false, false, false]);
  expect(localStorage.getItem(CLOSED_KEY)).toBeNull();
  expect(localStorage.getItem(INIT_KEY)).toBeNull();
  sidebar.stop();
  client.open();
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(2);
});

it('retires legacy defaults without sending an account-data write', async () => {
  localStorage.setItem(CLOSED_KEY, JSON.stringify([THREADS, WORK]));
  localStorage.setItem(INIT_KEY, JSON.stringify([THREADS, WORK]));
  const client = login();
  client.open().defaults(WORK);
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(CLOSED_KEY)).toBeNull();
  expect(localStorage.getItem(INIT_KEY)).toBeNull();
});

it('keeps legacy and pending edits on a future version without overwriting it', async () => {
  localStorage.setItem(CLOSED_KEY, JSON.stringify([ROOMS]));
  const client = login();
  client.receive({ version: 2, folds: { [ROOMS]: true } });
  const sidebar = client.open();
  expect(sidebar.closed(ROOMS)).toBe(false);
  sidebar.toggle(WORK, true);
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(CLOSED_KEY)).not.toBeNull();
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [WORK]: true });
});

it('ignores account data from a superseded binding even before its cleanup runs', () => {
  const old = login();
  const sidebar = old.open();
  sidebar.defaults(WORK);
  const other = login(BOB, 'B').open(sidebar.store);
  old.receive(content({ [ROOMS]: true }));
  expect(other.closed(ROOMS)).toBe(false);
  expect(other.closed(WORK)).toBe(false);
  expect(localStorage.getItem(sidebarFoldsCacheStorageKey(ALICE))).toBeNull();
});

it('does not recreate signed-out keys on a late write', async () => {
  putSession({ baseUrl: 'https://example.org', userId: BOB, deviceId: 'B', accessToken: 't' });
  const session = putSession({
    baseUrl: 'https://example.org',
    userId: ALICE,
    deviceId: 'A',
    accessToken: 't',
  });
  const client = login();
  const inFlight = deferred();
  client.write.mockImplementationOnce(() => inFlight.promise);
  const sidebar = client.open();
  sidebar.toggle(ROOMS, true);
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);

  removeSession(session.sessionId);
  clearClosedNavCategoriesStore(ALICE);
  sidebar.toggle(ROOMS, false); // the shell can still be mounted during sign-out
  client.receive(content({ [ROOMS]: true }));
  const other = login(BOB, 'B').open(sidebar.store);
  inFlight.resolve();
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);
  expect(other.store.get(sidebarFoldsAccountAtom)).toEqual({ userId: BOB, folds: {} });
  expect(other.closed(ROOMS)).toBe(false);
  expect(localStorage.getItem(sidebarFoldsPendingStorageKey(ALICE, 'A'))).toBeNull();
  expect(localStorage.getItem(sidebarFoldsCacheStorageKey(ALICE))).toBeNull();
});
