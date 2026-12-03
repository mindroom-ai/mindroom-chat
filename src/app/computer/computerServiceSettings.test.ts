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

  it('honors the legacy key for a single session until the account writes its own value', () => {
    addSession(ALICE, 'https://one.example');
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
    const store = createStore();
    const preference = getComputerServicePreferenceAtom(ALICE);
    expect(store.get(preference)).toBe('https://example.org');

    expect(store.set(preference, null)).toBe(true);
    expect(localStorage.getItem(aliceKey)).toBe('null');
    expect(loadComputerServicePreference(ALICE)).toBeNull();
    localStorage.setItem(aliceKey, '""');
    expect(loadComputerServicePreference(ALICE)).toBe('');
    localStorage.setItem(aliceKey, '');
    expect(loadComputerServicePreference(ALICE)).toBeNull();
  });

  it('ignores the ambiguous legacy key with multiple sessions and saves separate overrides', () => {
    addSession(ALICE, 'https://one.example');
    addSession(BOB, 'https://two.example');
    localStorage.setItem(COMPUTER_SERVICE_STORAGE_KEY, '"https://example.org"');
    const alice = getComputerServicePreferenceAtom(ALICE);
    const bob = getComputerServicePreferenceAtom(BOB);
    const store = createStore();
    expect(store.get(alice)).toBeNull();
    expect(store.get(bob)).toBeNull();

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
