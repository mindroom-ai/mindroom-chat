import { useEffect } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getAuthoritativeClientConfig,
  useAuthoritativeClientConfig,
  useClientConfig,
  type ClientConfig,
} from '../config/useClientConfig';
import { abortDeadline } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import { MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  getStorageKeysSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { decodeUnpaddedBase64, hasControls, onlyKeys } from '../matrix/matrixHttpEncoding';
import type { MatrixDevicePin } from '../matrix/runtimeDeviceTrust';
import {
  matrixDevicePinsStorageKey,
  matrixDevicePinsStoragePrefix,
} from '../preferences/accountStorageKeys';
import { chosenServerComputers, trustedServerOrigins } from './agentServer';
import { clientSessions } from './clientSessions';
import {
  loadComputerServicePreference,
  getComputerServicePreferenceAtom,
} from './computerServiceSettings';
import { onDirectOriginRecovery } from './mindroomTransportLifecycle';

const PIN_PATH = '/api/client-sessions/matrix-devices';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 8_000;

const parsePins = (value: unknown): MatrixDevicePin[] | undefined => {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.devices)) return undefined;
  const pins: MatrixDevicePin[] = [];
  const ids = new Set<string>();
  for (const pin of value.devices as unknown[]) {
    if (!isRecord(pin) || !onlyKeys(pin, ['user_id', 'device_id', 'ed25519', 'curve25519']))
      return undefined;
    const { user_id, device_id, ed25519, curve25519 } = pin;
    if (
      typeof user_id !== 'string' ||
      !/^@[^:]+:.+$/.test(user_id) ||
      user_id.length > 1024 ||
      hasControls(user_id) ||
      typeof device_id !== 'string' ||
      !device_id ||
      device_id.length > 255 ||
      hasControls(device_id) ||
      typeof ed25519 !== 'string' ||
      !decodeUnpaddedBase64(ed25519, 32) ||
      typeof curve25519 !== 'string' ||
      !decodeUnpaddedBase64(curve25519, 32)
    )
      return undefined;
    const id = JSON.stringify([user_id, device_id]);
    if (ids.has(id)) return undefined;
    ids.add(id);
    pins.push({ user_id, device_id, ed25519, curve25519 });
  }
  return pins;
};

const chosenHttpsOrigins = (
  computers: NonNullable<ClientConfig['mindroom']>['computers'],
  preference: string | null
) => {
  const origins = trustedServerOrigins(computers) ?? new Set<string>();
  if (preference) origins.add(preference);
  return new Set([...origins].filter((origin) => origin.startsWith('https:')));
};

export const readSecretRequestPins = (viewer: string, origin: string): MatrixDevicePin[] => {
  if (!viewer || !origin.startsWith('https:')) return [];
  const storage = getSafeLocalStorage();
  const key = matrixDevicePinsStorageKey(viewer, origin);
  const raw = getStorageItemSafe(storage, key);
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && typeof value.readAt === 'number' && Number.isSafeInteger(value.readAt)) {
      const age = Date.now() - value.readAt;
      const pins = age >= 0 && age < MAX_AGE_MS ? parsePins(value) : undefined;
      if (pins) return pins;
    }
  } catch {
    // Corrupt records never grant authority.
  }
  removeStorageItemSafe(storage, key);
  return [];
};

const transient = (status: number) =>
  status === 0 || status >= 500 || [408, 425, 429].includes(status);

const refreshPins = async (mx: MatrixClient, viewer: string, origin: string, stop: AbortSignal) => {
  const deadline = abortDeadline(REFRESH_TIMEOUT_MS, stop);
  const { signal } = deadline;
  const isCurrent = () =>
    !stop.aborted &&
    !isClientDeactivated(mx) &&
    chosenHttpsOrigins(
      chosenServerComputers(undefined, getAuthoritativeClientConfig()),
      loadComputerServicePreference(viewer)
    ).has(origin);
  const allowed = () => !signal.aborted && isCurrent();
  const storage = getSafeLocalStorage();
  const key = matrixDevicePinsStorageKey(viewer, origin);
  try {
    if (!allowed()) return;
    const response = await clientSessions(mx, origin).send(
      PIN_PATH,
      { method: 'GET', redirect: 'error', signal },
      undefined,
      allowed
    );
    if (transient(response.status)) return;
    const value: unknown = response.ok
      ? await untilAborted(response.json(), signal).catch((error: unknown) => {
          if (!(error instanceof SyntaxError)) throw error;
          return undefined;
        })
      : undefined;
    if (!allowed()) return;
    const devices = parsePins(value);
    if (
      !devices ||
      !setStorageItemSafe(storage, key, JSON.stringify({ v: 1, devices, readAt: Date.now() }))
    )
      removeStorageItemSafe(storage, key);
  } catch (error) {
    // A definite sign-in refusal also revokes old pins; an unavailable host may return later.
    if (isCurrent() && error instanceof MindroomServerError && !transient(error.status))
      removeStorageItemSafe(storage, key);
  } finally {
    deadline.stop();
  }
};

/** One warmer for the signed-in account, independent of which rooms or cards are open. */
export function SecretRequestPinsFeature() {
  const mx = useMatrixClient();
  const store = useStore();
  const shown = useClientConfig();
  const authority = useAuthoritativeClientConfig();
  const retained = chosenServerComputers(shown, authority);
  const refreshable = chosenServerComputers(undefined, authority);
  const canPrune = authority !== 'pending';
  useEffect(() => {
    const viewer = mx.getUserId();
    if (!viewer || isClientDeactivated(mx)) return undefined;
    const pending = new Map<string, AbortController>();
    let disposed = false;
    const dispose = () => {
      disposed = true;
      for (const stop of pending.values()) stop.abort();
      pending.clear();
    };
    const refresh = (recovered?: string, restart = false) => {
      if (disposed) return;
      const preference = loadComputerServicePreference(viewer);
      const origins = chosenHttpsOrigins(refreshable, preference);
      for (const [origin, stop] of pending) {
        if (origins.has(origin)) continue;
        stop.abort();
        pending.delete(origin);
      }
      if (canPrune && !recovered) {
        const kept = chosenHttpsOrigins(retained, preference);
        const prefix = matrixDevicePinsStoragePrefix(viewer);
        const storage = getSafeLocalStorage();
        for (const key of getStorageKeysSafe(storage)) {
          if (key.startsWith(prefix) && !kept.has(key.slice(prefix.length)))
            removeStorageItemSafe(storage, key);
        }
      }
      for (const origin of origins) {
        if (recovered && origin !== recovered) continue;
        const previous = pending.get(origin);
        if (previous && !restart) continue;
        previous?.abort();
        const stop = new AbortController();
        pending.set(origin, stop);
        void refreshPins(mx, viewer, origin, stop.signal).finally(() => {
          if (pending.get(origin) === stop) pending.delete(origin);
        });
      }
    };
    const unregister = onClientDeactivate(mx, dispose);
    const stopWatching = onDirectOriginRecovery(mx, (origin) => refresh(origin, true), dispose);
    // Revoke pending reads on the Settings write itself, not on the next React render.
    const unsubscribe = store.sub(getComputerServicePreferenceAtom(viewer), () => refresh());
    refresh();
    return () => {
      dispose();
      stopWatching();
      unregister();
      unsubscribe();
    };
  }, [mx, retained, refreshable, canPrune, store]);
  return null;
}
