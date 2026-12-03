import { useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { createUserScopedAtomRegistry } from '../lib/state/userScopedAtomRegistry';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { listSessions } from '../matrix/session/sessions';
import { computerServiceStorageKey } from '../preferences/accountStorageKeys';
import { resolveComputerApiUrl } from './api';

/** Legacy device-wide key, migrated only to the sole stored account. */
export const COMPUTER_SERVICE_STORAGE_KEY = 'mindroomComputerService.v1';

// null follows the deployment, or the server agents publish, an empty string disables computers, and an
// origin overrides it. Keep each account's preference on this device, not in Matrix account data.
export type ComputerServicePreference = string | null;

const parsePreference = (raw: string): ComputerServicePreference => {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === '') return '';
    return typeof value === 'string' ? (resolveComputerApiUrl(value) ?? null) : null;
  } catch {
    return null;
  }
};

const getSoleSessionUserId = (storage: Storage | undefined): string | undefined => {
  const sessions = listSessions(storage);
  return sessions.length === 1 ? sessions[0]?.userId : undefined;
};

const moveLegacyPreference = (
  storage: Storage | undefined,
  key: string,
  raw: string
): ComputerServicePreference => {
  const value = parsePreference(raw);
  if (value === null || setStorageItemSafe(storage, key, JSON.stringify(value))) {
    removeStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  }
  return value;
};

/** Resolve the legacy value against the existing sessions before storing a login. */
export const migrateLegacyComputerServicePreference = (
  storage: Storage | undefined = getSafeLocalStorage()
): void => {
  const legacy = getStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  if (legacy === null) return;

  const userId = getSoleSessionUserId(storage);
  if (userId) {
    const key = computerServiceStorageKey(userId);
    if (getStorageItemSafe(storage, key) === null) {
      moveLegacyPreference(storage, key, legacy);
      return;
    }
  }
  // There is no unambiguous owner, or the sole account already has a scoped value.
  removeStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
};

export const loadComputerServicePreference = (
  userId: string,
  storage: Storage | undefined = getSafeLocalStorage()
): ComputerServicePreference => {
  if (!userId) return null;

  const key = computerServiceStorageKey(userId);
  const scoped = getStorageItemSafe(storage, key);
  if (scoped !== null) return parsePreference(scoped);

  const legacy = getStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  if (legacy === null || getSoleSessionUserId(storage) !== userId) return null;
  return moveLegacyPreference(storage, key, legacy);
};

export const resolveComputerServiceUrl = (
  preference: ComputerServicePreference,
  deploymentUrl?: string
): string | undefined => resolveComputerApiUrl(preference ?? deploymentUrl);

const registry = createUserScopedAtomRegistry({
  create: (userId) => {
    const preferenceAtom = atom<ComputerServicePreference>(loadComputerServicePreference(userId));
    return atom(
      (get) => get(preferenceAtom),
      (_get, set, value: ComputerServicePreference): boolean => {
        if (!userId) return false;
        let next: ComputerServicePreference | undefined = value;
        if (value !== null) next = value.trim() === '' ? '' : resolveComputerApiUrl(value);
        if (next === undefined) return false;
        if (
          !setStorageItemSafe(
            getSafeLocalStorage(),
            computerServiceStorageKey(userId),
            JSON.stringify(next)
          )
        ) {
          return false;
        }
        set(preferenceAtom, next);
        return true;
      }
    );
  },
  getStorageKey: computerServiceStorageKey,
  cacheEmptyUserId: false,
});

export const getComputerServicePreferenceAtom = registry.getOrCreate;

/** The active account's preference. Keep the unpersisted no-account atom stable across renders. */
export const useComputerServicePreference = () => {
  const userId = useOptionalMatrixClient()?.getUserId() ?? '';
  return useAtom(useMemo(() => getComputerServicePreferenceAtom(userId), [userId]));
};

export const clearComputerServicePreferenceStore = (userId: string): void => {
  registry.clear(userId);
  // Sign-out removes the session first. Don't leave a device-wide origin that a remaining or
  // future account could inherit when it becomes the only session.
  removeStorageItemSafe(getSafeLocalStorage(), COMPUTER_SERVICE_STORAGE_KEY);
};
