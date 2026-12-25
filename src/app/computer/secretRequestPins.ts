import { useEffect } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getClientConfig, useClientConfig, type ClientConfig } from '../config/useClientConfig';
import { abortDeadline } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import { MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { isClientDeactivated, onClientDeactivate } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { decodeUnpaddedBase64, hasControls, onlyKeys } from '../matrix/matrixHttpEncoding';
import type { MatrixDevicePin } from '../matrix/runtimeDeviceTrust';
import { matrixDevicePinsStoragePrefix } from '../preferences/accountStorageKeys';
import { trustedServerOrigins } from './agentServer';
import { clientSessions } from './clientSessions';
import {
  loadComputerServicePreference,
  useComputerServicePreference,
} from './computerServiceSettings';
import { clientMindroomTransports } from './mindroomTransportLifecycle';

const PIN_PATH = '/api/client-sessions/matrix-devices';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 8_000;
const storageKey = (viewer: string, origin: string) =>
  matrixDevicePinsStoragePrefix(viewer) + origin;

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

const chosenHttpsOrigins = (config: ClientConfig | undefined, preference: string | null) => {
  const origins = trustedServerOrigins(config?.mindroom?.computers) ?? new Set<string>();
  if (preference) origins.add(preference);
  return [...origins].filter((origin) => origin.startsWith('https:'));
};

export const readSecretRequestPins = (viewer: string, origin: string): MatrixDevicePin[] => {
  if (!viewer || !origin.startsWith('https:')) return [];
  const storage = getSafeLocalStorage();
  const key = storageKey(viewer, origin);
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
  const allowed = () =>
    !signal.aborted &&
    !isClientDeactivated(mx) &&
    chosenHttpsOrigins(getClientConfig(), loadComputerServicePreference(viewer)).includes(origin);
  const storage = getSafeLocalStorage();
  const key = storageKey(viewer, origin);
  if (!allowed()) {
    deadline.stop();
    return;
  }
  try {
    const response = await clientSessions(mx, origin).send(
      PIN_PATH,
      { method: 'GET', redirect: 'error', signal },
      undefined,
      allowed,
      { retryUnauthorized: false }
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
    if (allowed() && error instanceof MindroomServerError && !transient(error.status))
      removeStorageItemSafe(storage, key);
  } finally {
    deadline.stop();
  }
};

/** One warmer for the signed-in account, independent of which rooms or cards are open. */
export function SecretRequestPinsFeature() {
  const mx = useMatrixClient();
  const config = useClientConfig();
  const [preference] = useComputerServicePreference();
  useEffect(() => {
    const viewer = mx.getUserId();
    const origins = chosenHttpsOrigins(config, preference);
    if (!viewer || !origins.length || isClientDeactivated(mx)) return undefined;
    const stop = new AbortController();
    const pending = new Set<string>();
    const refresh = (recovered?: string) => {
      for (const origin of origins) {
        if ((recovered && origin !== recovered) || pending.has(origin)) continue;
        pending.add(origin);
        void refreshPins(mx, viewer, origin, stop.signal).finally(() => pending.delete(origin));
      }
    };
    const { recoveryListeners } = clientMindroomTransports(mx);
    const unregister = onClientDeactivate(mx, () => stop.abort());
    recoveryListeners.set(refresh, () => stop.abort());
    refresh();
    return () => {
      stop.abort();
      recoveryListeners.delete(refresh);
      unregister();
    };
  }, [mx, config, preference]);
  return null;
}
