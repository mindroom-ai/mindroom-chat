import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  COMPUTER_SERVICE_STORAGE_KEY,
  getComputerServicePreferenceAtom,
  loadComputerServicePreference,
} from '../../computer/computerServiceSettings';
import { getRoomInputDraftKey, roomIdToMsgDraftAtomFamily } from '../../composer/roomInputDrafts';
import { clearLongTextHydrationCache } from '../../matrix/protocol/longText';
import { clearCanvasPageCache } from '../../messages/canvas/canvasPageCache';
import { clearInlineCanvasHeightCache } from '../../messages/canvas/inlineCanvasHeightCache';
import { clearInlineImageSizeCache } from '../../messages/html/inlineImageSizeCache';
import { clearAttachmentRepositoryMemory } from '../../event-store/cache/attachmentRepository';
import { clearIOSPushState } from '../../notifications/push/iosPush';
import { clearRecentThreadsStore } from '../../event-store/threads/recentThreads';
import { clearRecentlyOpenedPanelHeightStore } from '../../preferences/recentlyOpenedPanelHeight';
import { clearCallWindowStore } from '../../calls/window/callWindowState';
import { clearThreadSidebarPreferencesStore } from '../../threads/cross-room/threadSidebarPreferences';
import { getMeetingDetectionAtom } from '../../preferences/meetingDetection';
import { clearQuickCaptureRoomStore } from '../../preferences/quickCaptureRoom';
import { getSpaceOpeningPagesAtom } from '../../preferences/spaceOpeningPage';
import { clearRoomThreadFiltersStore } from '../../threads/overview/roomThreadFilterState';
import { clearCompactRoomSectionsStore } from '../../threads/overview/compactRoomSections';
import {
  getNavScrollMemory,
  getThreadNavScrollMemory,
  makeNavScrollMemoryKey,
  saveNavScrollMemory,
} from '../../ui/nav/navScrollMemoryState';
import { clearRoomViewModeStore } from '../../navigation/roomViewMode';
import { clearToolCallOverrides } from '../../messages/toolCallVisibility';
import { clearThreadSummarySharedState } from '../../event-store/threads/threadSummaryState';
import {
  accountStorageKeys,
  computerServiceStorageKey,
  ignoredThreadsPendingStorageKey,
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  pluginPanelWidthStorageKey,
  savedThreadViewsPendingStorageKey,
  sidebarFoldsCacheStorageKey,
  sidebarFoldsPendingStorageKey,
} from '../../preferences/accountStorageKeys';
import { pendingRoamingSettingsKey } from '../../preferences/roamingSettings';
import {
  clearThreadReceiptTargets,
  getRoomReceiptTargetTs,
} from '../../matrix/threadReceiptTargets';
import {
  SESSION_STORE_KEY,
  createSessionId,
  getSessionScopedStorageKey,
  putSession,
  removeSession,
} from '../../matrix/session/sessions';
import {
  deleteCacheStoreDb,
  getCacheStoreDbName,
  getLegacyRoomEventCacheDbName,
  getLegacySessionScopedCacheDbNames,
  getLegacyThreadEventCacheDbName,
  getLegacyThreadSummaryCacheDbName,
} from '../../event-store/cache/db';
import {
  MINDROOM_SINGLETON_INDEXED_DB_NAMES,
  clearInMemoryCaches,
  clearSessionNativeState,
  clearSessionUiState,
  clearUserUiState,
  deleteSessionCaches,
  getSessionIndexedDbNames,
} from './sessionCleanup';

const recallFeature = vi.hoisted(() => ({ loaded: false }));
vi.mock('../../search/recallSettings', () => {
  recallFeature.loaded = true;
  return { clearRecallSettings: vi.fn() };
});

it('clears just the departing recall settings without loading the search feature', () => {
  const values = stubLocalStorage();
  const placeholder = '{"mode":"keywords","unchosen":true}';
  for (const session of ['departing', 'remaining']) {
    values.set(getSessionScopedStorageKey(session, 'history-search-v1'), placeholder);
    values.set(getSessionScopedStorageKey(session, 'history-search-notice-v1'), '1');
  }
  clearSessionUiState('departing');
  expect(recallFeature.loaded).toBe(false);
  expect([...values]).toEqual([
    [getSessionScopedStorageKey('remaining', 'history-search-v1'), placeholder],
    [getSessionScopedStorageKey('remaining', 'history-search-notice-v1'), '1'],
  ]);
});

vi.mock('../../matrix/protocol/longText', () => ({
  clearLongTextHydrationCache: vi.fn(),
}));

vi.mock('../../messages/canvas/canvasPageCache', () => ({ clearCanvasPageCache: vi.fn() }));
vi.mock('../../messages/canvas/inlineCanvasHeightCache', () => ({
  clearInlineCanvasHeightCache: vi.fn(),
}));
vi.mock('../../messages/html/inlineImageSizeCache', () => ({ clearInlineImageSizeCache: vi.fn() }));

vi.mock('../../event-store/cache/attachmentRepository', () => ({
  clearAttachmentRepositoryMemory: vi.fn(),
}));

const stubLocalStorage = (): Map<string, string> => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  });
  return values;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it('removes only the logged-out account composer drafts from storage and memory', () => {
  const values = stubLocalStorage();
  const aliceKey = getRoomInputDraftKey('@draft-alice:example.org', '!room:example.org', '$root');
  const bobKey = getRoomInputDraftKey('@draft-bob:example.org', '!room:example.org', '$root');
  const store = createStore();
  const draft = [{ type: 'paragraph' as const, children: [{ text: 'Private draft' }] }];
  store.set(roomIdToMsgDraftAtomFamily(aliceKey), draft);
  store.set(roomIdToMsgDraftAtomFamily(bobKey), draft);
  void clearUserUiState('@draft-alice:example.org');
  expect(values.size).toBe(1);
  expect(store.get(roomIdToMsgDraftAtomFamily(aliceKey))).toEqual([]);
  expect(store.get(roomIdToMsgDraftAtomFamily(bobKey))).toEqual(draft);
  roomIdToMsgDraftAtomFamily.remove(aliceKey);
  expect(createStore().get(roomIdToMsgDraftAtomFamily(aliceKey))).toEqual([]);
});

it('forgets local meeting detection only for the departing Matrix session', () => {
  const values = stubLocalStorage();
  const user = '@alice:example.org';
  const departing = createSessionId('https://one.example', user);
  const remaining = createSessionId('https://two.example', user);
  const store = createStore();
  const pref = { enabled: true, roomId: '!meeting:example.org' };
  store.set(getMeetingDetectionAtom(departing), pref);
  store.set(getMeetingDetectionAtom(remaining), pref);

  clearSessionUiState(departing);

  expect(values.has(`meetingDetection:${departing}`)).toBe(false);
  expect(store.get(getMeetingDetectionAtom(departing))).toEqual({ enabled: false, roomId: null });
  expect(store.get(getMeetingDetectionAtom(remaining))).toEqual(pref);
});

it('forgets opening pages only for the departing Matrix session', () => {
  const values = stubLocalStorage();
  const departing = createSessionId('https://one.example', '@alice:example.org');
  const remaining = createSessionId('https://two.example', '@alice:example.org');
  const spaceId = '!garden:example.org';
  const store = createStore();
  store.set(getSpaceOpeningPagesAtom(departing), spaceId, 'threads');
  store.set(getSpaceOpeningPagesAtom(remaining), spaceId, 'overview');

  clearSessionUiState(departing);

  expect([...values.keys()]).toEqual([`spaceOpeningPage:${remaining}`]);
  expect(store.get(getSpaceOpeningPagesAtom(departing)).has(spaceId)).toBe(false);
  expect(store.get(getSpaceOpeningPagesAtom(remaining)).get(spaceId)).toBe('overview');
  clearSessionUiState(remaining);
});

const seed = (values: Map<string, string>, keys: string[]): string[] => {
  keys.forEach((key) => values.set(key, '1'));
  return keys;
};

it('removes the keys each module keeps for the logged-out account, and no other account', () => {
  const values = stubLocalStorage();
  seed(values, accountStorageKeys('@alice:example.org'));
  const bobKeys = seed(values, accountStorageKeys('@bob:example.org'));
  void clearUserUiState('@alice:example.org');
  expect([...values.keys()]).toEqual(bobKeys);
});

it('clears only the logged-out account receipt targets from storage and memory', async () => {
  const values = stubLocalStorage();
  const alice = '@alice:example.org';
  const bob = '@bob:example.org';
  const room = '!room:example.org';
  const key = (user: string) => `mindroom.threadReceiptTargets:${encodeURIComponent(user)}`;
  for (const user of [alice, bob]) {
    values.set(key(user), JSON.stringify([[room, '$root', '$target', 123]]));
    expect(getRoomReceiptTargetTs(user, room, '$target')).toBe(123);
  }
  await clearUserUiState(alice);
  expect(values.has(key(alice))).toBe(false);
  expect(getRoomReceiptTargetTs(alice, room, '$target')).toBeUndefined();
  expect(values.has(key(bob))).toBe(true);
  expect(getRoomReceiptTargetTs(bob, room, '$target')).toBe(123);
  clearThreadReceiptTargets(alice);
  clearThreadReceiptTargets(bob);
});

it('drops the signed-out computer preference and the legacy key, but keeps the other account', async () => {
  const values = stubLocalStorage();
  const alice = '@alice:one.example';
  const bob = '@bob:two.example';
  const aliceSession = putSession({
    userId: alice,
    baseUrl: 'https://one.example',
    deviceId: 'A',
    accessToken: 'token',
  });
  const bobSession = putSession({
    userId: bob,
    baseUrl: 'https://two.example',
    deviceId: 'B',
    accessToken: 'token',
  });
  const store = createStore();
  const aliceAtom = getComputerServicePreferenceAtom(alice);
  const bobAtom = getComputerServicePreferenceAtom(bob);
  store.set(aliceAtom, 'https://one.example');
  store.set(bobAtom, 'https://two.example');

  // The account registry is updated before UI teardown during sign-out.
  values.set(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
  removeSession(aliceSession.sessionId);
  await clearUserUiState(alice);
  expect(values.has(COMPUTER_SERVICE_STORAGE_KEY)).toBe(false);
  expect(values.has(computerServiceStorageKey(alice))).toBe(false);
  expect(getComputerServicePreferenceAtom(alice)).not.toBe(aliceAtom);
  expect(store.get(getComputerServicePreferenceAtom(alice))).toBeNull();
  expect(getComputerServicePreferenceAtom(bob)).toBe(bobAtom);
  expect(store.get(bobAtom)).toBe('https://two.example');
  expect(loadComputerServicePreference(bob)).toBe('https://two.example');

  values.set(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
  removeSession(bobSession.sessionId);
  await clearUserUiState(bob);
  expect(values.has(COMPUTER_SERVICE_STORAGE_KEY)).toBe(false);
});

it('clears saved thread views by exact account key, even when one user ID prefixes another', async () => {
  const values = stubLocalStorage();
  const key = 'mindroom.savedThreadViews:@alice:example.org';
  const otherKey = 'mindroom.savedThreadViews:@alice:example.org:8448';
  seed(values, [key, otherKey]);

  await clearUserUiState('@alice:example.org');

  expect(values.has(key)).toBe(false);
  expect(values.has(otherKey)).toBe(true);
});

const perPanelOrDevice = (userId: string) => [
  pluginPanelWidthStorageKey(userId, 'notes/list'),
  pendingRoamingSettingsKey(userId, 'DEVICE'),
  sidebarFoldsPendingStorageKey(userId, 'DEVICE'),
  ignoredThreadsPendingStorageKey(userId, 'DEVICE'),
  savedThreadViewsPendingStorageKey(userId, 'DEVICE'),
];

it('removes the logged-out account plugin panel widths and pending edits', () => {
  const values = stubLocalStorage();
  seed(values, perPanelOrDevice('@alice:example.org'));
  const bobKeys = seed(values, perPanelOrDevice('@bob:example.org'));
  void clearUserUiState('@alice:example.org');
  expect([...values.keys()]).toEqual(bobKeys);
});

it('keeps those of a stored login whose user ID starts with the logged-out one', () => {
  const values = stubLocalStorage();
  const userId = '@alice:example.org:8448';
  putSession({ baseUrl: 'https://example.org', userId, deviceId: 'DEVICE', accessToken: 't' });
  const alice = '@alice:example.org';
  seed(values, [
    ...perPanelOrDevice(alice),
    legacyClosedNavCategoriesStorageKey(alice),
    legacyInitializedNavCategoriesStorageKey(alice),
    sidebarFoldsCacheStorageKey(alice),
    sidebarFoldsPendingStorageKey(userId, 'ORPHAN'),
  ]);
  const kept = seed(values, perPanelOrDevice(userId));
  void clearUserUiState('@alice:example.org');
  expect([...values.keys()]).toEqual([SESSION_STORE_KEY, ...kept]);
});

it('removes those of a logged-out user ID that starts with a stored one', () => {
  const values = stubLocalStorage();
  const userId = '@alice:example.org';
  putSession({ baseUrl: 'https://example.org', userId, deviceId: 'DEVICE', accessToken: 't' });
  const kept = seed(values, perPanelOrDevice(userId));
  seed(values, perPanelOrDevice('@alice:example.org:8448'));
  void clearUserUiState('@alice:example.org:8448');
  expect([...values.keys()]).toEqual([SESSION_STORE_KEY, ...kept]);
});

vi.mock('../../notifications/push/iosPush', () => ({
  IOS_PUSH_LOCAL_STORAGE_KEY_PREFIX: 'mindroom_ios_push_',
  clearIOSPushState: vi.fn(),
}));

vi.mock('../../event-store/threads/recentThreads', () => ({
  clearRecentThreadsStore: vi.fn(),
}));

vi.mock('../../preferences/recentlyOpenedPanelHeight', () => ({
  clearRecentlyOpenedPanelHeightStore: vi.fn(),
}));

vi.mock('../../calls/window/callWindowState', () => ({
  clearCallWindowStore: vi.fn(),
}));

vi.mock('../../threads/cross-room/threadSidebarPreferences', () => ({
  clearThreadSidebarPreferencesStore: vi.fn(),
}));

vi.mock('../../preferences/quickCaptureRoom', () => ({
  clearQuickCaptureRoomStore: vi.fn(),
}));

vi.mock('../../threads/overview/compactRoomSections', () => ({
  clearCompactRoomSectionsStore: vi.fn(),
}));

vi.mock('../../threads/overview/roomThreadFilterState', () => ({
  clearRoomThreadFiltersStore: vi.fn(),
}));

vi.mock('../../navigation/roomViewMode', () => ({
  clearRoomViewModeStore: vi.fn(),
}));

vi.mock('../../messages/toolCallVisibility', () => ({
  clearToolCallOverrides: vi.fn(),
}));

vi.mock('../../event-store/threads/threadSummaryState', () => ({
  clearThreadSummarySharedState: vi.fn(),
}));

// ISSUE-207 P2.3: sessionCleanup now imports directly from `cacheStore`
// (the shim modules are gone). This single mock covers every accessor
// the module needs. Legacy DB name accessors are STILL exported by the
// store (via the `legacyCacheDbNames` submodule) so logout cleanup
// keeps working for rolled-back installs that never opened v3.
vi.mock('../../event-store/cache/db', () => ({
  LEGACY_MINDROOM_ROOM_EVENT_CACHE_DB_NAME: 'mindroom-room-event-cache',
  LEGACY_MINDROOM_THREAD_EVENT_CACHE_DB_NAME: 'mindroom-thread-event-cache',
  LEGACY_MINDROOM_THREAD_SUMMARY_CACHE_DB_NAME: 'mindroom-thread-summary-cache',
  MINDROOM_CACHE_DB_BASE_NAME: 'mindroom-cache',
  deleteCacheStoreDb: vi.fn().mockResolvedValue(undefined),
  getCacheStoreDbName: vi.fn((sessionId: string) => `mindroom-cache::${sessionId}`),
  getLegacyRoomEventCacheDbName: vi.fn((sessionId: string) => `room-cache::${sessionId}`),
  getLegacyThreadEventCacheDbName: vi.fn((sessionId: string) => `thread-cache::${sessionId}`),
  getLegacyThreadSummaryCacheDbName: vi.fn((sessionId: string) => `summary-cache::${sessionId}`),
  getLegacySessionScopedCacheDbNames: vi.fn((sessionId: string) => [
    `room-cache::${sessionId}`,
    `thread-cache::${sessionId}`,
    `summary-cache::${sessionId}`,
  ]),
  revokeAllCacheStoreWrites: vi.fn(),
}));

describe('MindRoom session cleanup', () => {
  const originalIndexedDB = (globalThis as { indexedDB?: unknown }).indexedDB;
  let deleteCalls: string[];

  beforeEach(() => {
    deleteCalls = [];
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      deleteDatabase: vi.fn((dbName: string) => {
        deleteCalls.push(dbName);
        const request: {
          onsuccess?: () => void;
          onerror?: () => void;
          onblocked?: () => void;
        } = {};
        queueMicrotask(() => request.onsuccess?.());
        return request;
      }),
    };
  });

  afterEach(() => {
    (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
    vi.clearAllMocks();
  });

  it('exposes MindRoom-owned app cleanup keys from one boundary', () => {
    // ISSUE-207 P2.1 (D8) / P2.3: legacy singleton names are RETAINED
    // here so logout cleanup keeps working on installs that never opened
    // v3 (e.g. rolled-back binaries); the unified `mindroom-cache` name
    // is listed alongside. The legacy summary DB is deleted per-session
    // via `getLegacySessionScopedCacheDbNames`, not through this list.
    expect(MINDROOM_SINGLETON_INDEXED_DB_NAMES).toEqual([
      'mindroom-room-event-cache',
      'mindroom-thread-event-cache',
      'mindroom-cache',
    ]);
  });

  it('derives session-scoped MindRoom IndexedDB names', () => {
    expect(getSessionIndexedDbNames('session-a')).toEqual([
      'thread-cache::session-a',
      'room-cache::session-a',
      'summary-cache::session-a',
      'mindroom-cache::session-a',
    ]);
    expect(vi.mocked(getLegacyThreadEventCacheDbName)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(getLegacyRoomEventCacheDbName)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(getLegacyThreadSummaryCacheDbName)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(getCacheStoreDbName)).toHaveBeenCalledWith('session-a');
  });

  it('deletes the unified DB plus every legacy per-session DB together', async () => {
    await deleteSessionCaches('session-a');

    // The unified deleteCacheStoreDb still gets called through the store
    // API. Every legacy per-session DB is deleted directly via the
    // origin's indexedDB.deleteDatabase gesture — the three-way legacy
    // split collapsed to a single unified DB in P2.1, but the logout
    // gesture must still target rolled-back installs.
    expect(vi.mocked(deleteCacheStoreDb)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(getLegacySessionScopedCacheDbNames)).toHaveBeenCalledWith('session-a');
    expect(deleteCalls.sort()).toEqual(
      ['room-cache::session-a', 'summary-cache::session-a', 'thread-cache::session-a'].sort()
    );
  });

  it('attempts every database without rejecting blocked logout cleanup', async () => {
    const blockedError = new Error('blocked');
    blockedError.name = 'CacheStoreBlockedError';
    vi.mocked(deleteCacheStoreDb).mockRejectedValueOnce(blockedError);
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      deleteDatabase: vi.fn((dbName: string) => {
        deleteCalls.push(dbName);
        const request: { onblocked?: () => void } = {};
        queueMicrotask(() => request.onblocked?.());
        return request;
      }),
    };

    await expect(deleteSessionCaches('session-a')).resolves.toBeUndefined();

    expect(vi.mocked(deleteCacheStoreDb)).toHaveBeenCalledWith('session-a');
    expect(deleteCalls.sort()).toEqual(
      ['room-cache::session-a', 'summary-cache::session-a', 'thread-cache::session-a'].sort()
    );
  });

  it('clears navigation and thread scroll positions only for the departing account', async () => {
    const userId = '@alice:example.com';
    const otherUserId = '@alice:example.com:8448';
    const key = makeNavScrollMemoryKey(userId, 'home');
    const otherKey = makeNavScrollMemoryKey(otherUserId, 'home');
    const navPosition = { scrollOffset: 400, measurements: [] };
    const threadPosition = { scrollTop: 200, anchors: [{ key: 'thread', offset: 8 }] };
    saveNavScrollMemory(key, navPosition);
    saveNavScrollMemory(otherKey, navPosition);
    getThreadNavScrollMemory(userId).set('dock', threadPosition);
    getThreadNavScrollMemory(otherUserId).set('dock', threadPosition);

    await clearUserUiState(userId);

    expect(getNavScrollMemory(key)).toBeUndefined();
    expect(getNavScrollMemory(otherKey)).toEqual(navPosition);
    expect(getThreadNavScrollMemory(userId).has('dock')).toBe(false);
    expect(getThreadNavScrollMemory(otherUserId).get('dock')).toEqual(threadPosition);
  });

  it('clears MindRoom UI, native, and in-memory state', () => {
    const removeItem = vi.fn();
    vi.stubGlobal('localStorage', { removeItem });

    void clearUserUiState('@alice:example.com');
    clearSessionUiState('session-a');
    void clearSessionNativeState('session-a');
    clearInMemoryCaches();

    expect(removeItem).toHaveBeenCalledWith('lastOpenThread@alice:example.com');
    expect(vi.mocked(clearRoomThreadFiltersStore)).toHaveBeenCalledWith('@alice:example.com');
    expect(vi.mocked(clearCompactRoomSectionsStore)).toHaveBeenCalledWith('@alice:example.com');
    expect(removeItem).toHaveBeenCalledWith('compactLaterSort:@alice:example.com');
    expect(removeItem).toHaveBeenCalledWith('crossRoomThreadFilters:@alice:example.com');
    expect(vi.mocked(clearQuickCaptureRoomStore)).toHaveBeenCalledWith('@alice:example.com');
    expect(vi.mocked(clearRecentThreadsStore)).toHaveBeenCalledWith('@alice:example.com');
    expect(removeItem).toHaveBeenCalledWith('recentRooms:@alice:example.com');
    expect(removeItem).toHaveBeenCalledWith('allThreadsLastDestination:@alice:example.com');
    expect(removeItem).toHaveBeenCalledWith('threadsScope:@alice:example.com');
    expect(vi.mocked(clearRecentlyOpenedPanelHeightStore)).toHaveBeenCalledWith(
      '@alice:example.com'
    );
    expect(vi.mocked(clearCallWindowStore)).toHaveBeenCalledWith('@alice:example.com');
    expect(vi.mocked(clearThreadSidebarPreferencesStore)).toHaveBeenCalledWith(
      '@alice:example.com'
    );
    expect(vi.mocked(clearRoomViewModeStore)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(clearToolCallOverrides)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(clearThreadSummarySharedState)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(clearIOSPushState)).toHaveBeenCalledWith('session-a');
    expect(vi.mocked(clearLongTextHydrationCache)).toHaveBeenCalledTimes(1);
    expect(clearCanvasPageCache).toHaveBeenCalledTimes(1);
    expect(clearInlineCanvasHeightCache).toHaveBeenCalledTimes(1);
    expect(clearInlineImageSizeCache).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearAttachmentRepositoryMemory)).toHaveBeenCalledTimes(1);
  });

  it('finishes clearing native state only once the push state is cleared', async () => {
    let answer: () => void = () => undefined;
    vi.mocked(clearIOSPushState).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        answer = resolve;
      })
    );

    let cleared = false;
    const clearing = clearSessionNativeState('session-a').then(() => {
      cleared = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(vi.mocked(clearIOSPushState)).toHaveBeenCalledWith('session-a');
    expect(cleared).toBe(false);

    answer();
    await clearing;
    expect(cleared).toBe(true);
  });
});
