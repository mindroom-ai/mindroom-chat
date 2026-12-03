// @vitest-environment jsdom
import { createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { putSession } from '../matrix/session/sessions';
import { computerServiceStorageKey } from '../preferences/accountStorageKeys';
import {
  COMPUTER_SERVICE_STORAGE_KEY,
  clearComputerServicePreferenceStore,
  getComputerServicePreferenceAtom,
  loadComputerServicePreference,
  migrateLegacyComputerServicePreference,
  resolveComputerServiceUrl,
} from './computerServiceSettings';

const ALICE = '@alice:one.example';
const BOB = '@bob:two.example';
const aliceKey = computerServiceStorageKey(ALICE);
const addSession = (userId: string, baseUrl: string) =>
  putSession({ userId, baseUrl, deviceId: 'DEVICE', accessToken: 'token' });

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  clearComputerServicePreferenceStore(ALICE);
  clearComputerServicePreferenceStore(BOB);
});

describe('account computer service preference', () => {
  it.each([
    null,
    'garbage',
    '{}',
    '42',
    '"javascript:alert(1)"',
    '"https://user:password@example.org"',
    '"https://example.org/api"',
  ])('ignores missing or invalid stored configuration %s', (stored) => {
    if (stored !== null) localStorage.setItem(aliceKey, stored);
    expect(loadComputerServicePreference(ALICE)).toBeNull();
  });

  it.each([
    ['" https://example.org/ "', 'https://example.org'],
    ['""', ''],
  ] as const)("migrates the sole account's legacy preference %s when read", (raw, preference) => {
    addSession(ALICE, 'https://one.example');
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, raw);

    expect(loadComputerServicePreference(ALICE)).toBe(preference);
    expect(localStorage.getItem(aliceKey)).toBe(JSON.stringify(preference));
    expect(localStorage.getItem(COMPUTER_SERVICE_STORAGE_KEY)).toBeNull();
  });

  it.each([
    ['null', null],
    ['""', ''],
    ['', null],
  ] as const)(
    'never replaces a present scoped value %j with the legacy value',
    (raw, preference) => {
      addSession(ALICE, 'https://one.example');
      localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
      localStorage.setItem(aliceKey, raw);

      expect(loadComputerServicePreference(ALICE)).toBe(preference);
      migrateLegacyComputerServicePreference();
      expect(localStorage.getItem(aliceKey)).toBe(raw);
      expect(localStorage.getItem(COMPUTER_SERVICE_STORAGE_KEY)).toBeNull();
    }
  );

  it('does not inherit the legacy preference when signed out or reading for another account', () => {
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
    expect(loadComputerServicePreference(ALICE)).toBeNull();
    addSession(ALICE, 'https://one.example');
    expect(loadComputerServicePreference(BOB)).toBeNull();
    expect(loadComputerServicePreference(ALICE)).toBe('https://example.org');
  });

  it('keeps the legacy preference if the scoped write is refused', () => {
    addSession(ALICE, 'https://one.example');
    const legacy = '"https://example.org"';
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, legacy);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    migrateLegacyComputerServicePreference();
    expect(loadComputerServicePreference(ALICE)).toBe('https://example.org');
    expect(localStorage.getItem(aliceKey)).toBeNull();
    expect(localStorage.getItem(COMPUTER_SERVICE_STORAGE_KEY)).toBe(legacy);
  });

  it.each(['null', 'garbage', '"https://example.org/path"'])(
    'discards an invalid or unset legacy value %s without writing a scoped value',
    (raw) => {
      addSession(ALICE, 'https://one.example');
      localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, raw);
      migrateLegacyComputerServicePreference();
      expect(localStorage.getItem(aliceKey)).toBeNull();
      expect(localStorage.getItem(COMPUTER_SERVICE_STORAGE_KEY)).toBeNull();
    }
  );

  it('ignores the ambiguous legacy key with multiple sessions and saves separate overrides', () => {
    addSession(ALICE, 'https://one.example');
    addSession(BOB, 'https://two.example');
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
    const alice = getComputerServicePreferenceAtom(ALICE);
    const bob = getComputerServicePreferenceAtom(BOB);
    const store = createStore();
    expect(store.get(alice)).toBeNull();
    expect(store.get(bob)).toBeNull();
    migrateLegacyComputerServicePreference();
    expect(localStorage.getItem(COMPUTER_SERVICE_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(aliceKey)).toBeNull();
    expect(localStorage.getItem(computerServiceStorageKey(BOB))).toBeNull();

    store.set(alice, 'https://one.example');
    store.set(bob, 'https://two.example');
    expect(store.get(alice)).toBe('https://one.example');
    expect(store.get(bob)).toBe('https://two.example');
    expect(loadComputerServicePreference(ALICE)).toBe('https://one.example');
    expect(loadComputerServicePreference(BOB)).toBe('https://two.example');
  });

  it('neither reads nor writes a preference without a Matrix user ID', () => {
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
    const store = createStore();
    const preference = getComputerServicePreferenceAtom('');
    expect(store.get(preference)).toBeNull();
    expect(store.set(preference, 'https://one.example')).toBe(false);
    expect(getComputerServicePreferenceAtom('')).not.toBe(preference);
    expect(localStorage.length).toBe(1);
  });

  it('uses the deployment only without an override, including explicit disable', () => {
    expect(resolveComputerServiceUrl(null, 'https://deployment.example')).toBe(
      'https://deployment.example'
    );
    expect(resolveComputerServiceUrl('', 'https://deployment.example')).toBeUndefined();
    expect(resolveComputerServiceUrl('https://custom.example/', 'https://deployment.example')).toBe(
      'https://custom.example'
    );
    expect(resolveComputerServiceUrl(null, '')).toBeUndefined();
  });

  it('persists normalized origins, explicit disable, and reset before publishing changes', () => {
    const store = createStore();
    expect(store.set(getComputerServicePreferenceAtom(ALICE), ' https://custom.example/ ')).toBe(
      true
    );
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBe('https://custom.example');
    expect(loadComputerServicePreference(ALICE)).toBe('https://custom.example');
    expect(store.set(getComputerServicePreferenceAtom(ALICE), '')).toBe(true);
    expect(loadComputerServicePreference(ALICE)).toBe('');
    expect(store.set(getComputerServicePreferenceAtom(ALICE), null)).toBe(true);
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
    expect(loadComputerServicePreference(ALICE)).toBeNull();
  });

  it.each([
    'http://remote.example',
    'https://user:secret@example.org',
    'https://example.org/path',
    'https://example.org?token=secret',
    'https://example.org#secret',
    'file:///tmp',
  ])('rejects %s before persisting or changing the endpoint', (value) => {
    const store = createStore();
    expect(store.set(getComputerServicePreferenceAtom(ALICE), value)).toBe(false);
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
    expect(localStorage.getItem(aliceKey)).toBeNull();
  });

  it('reports unavailable storage and keeps the current endpoint', () => {
    const store = createStore();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(store.set(getComputerServicePreferenceAtom(ALICE), 'https://custom.example')).toBe(
      false
    );
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
  });

  it('loads safely when reading storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadComputerServicePreference(ALICE)).toBeNull();
  });
});
