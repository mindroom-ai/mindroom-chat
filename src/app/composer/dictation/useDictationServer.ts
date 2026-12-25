import { useEffect, useState } from 'react';
import { isRecord } from '../../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../../lib/safeLocalStorage';
import {
  getNativeIOSSpeechAvailability,
  isNativeIOSAudioAvailable,
  shouldUseNativeIOSMicrophone,
  type NativeIOSSpeechAvailability,
} from '../../native/nativeAudio';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { dictationAvailabilityStorageKey } from '../../preferences/accountStorageKeys';
import type { IosMicrophonePriority } from '../../preferences/iosMicrophonePriority';
import { settingsAtom } from '../../preferences/settings';
import { useSettingValue } from '../../preferences/useSettingValue';
import { resolveComputerApiUrl } from '../../computer/api';
import {
  directMindroomTransport,
  isDirectOriginEligible,
  mindroomTransport,
} from '../../computer/mindroomTransport';
import { pinnedMatrixTarget, type MindroomFetch } from '../../lib/mindroomHttp';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import {
  expireTransientDictationCache,
  probeDictationAvailability,
  readCachedDictationAvailability,
  readCachedDictationReason,
  readCachedDictationRetryAt,
  readDictationTargetKey,
  shouldRetryDictationProbe,
  type DictationAvailabilityReason,
} from './api';

export type DictationServerInfo = {
  available: boolean;
  confirmed: boolean;
  temporarilyUnavailable: boolean;
  mode: 'server' | 'native-ios' | undefined;
  nativeLocale?: string;
  originTargetKey?: string;
  apiUrl: string | undefined;
  roomId: string | undefined;
  sessions: MindroomFetch | undefined;
};

/** Dictation can capture through native iOS audio or the browser's AudioWorklet. */
export const isDictationSupported = (microphonePriority?: IosMicrophonePriority): boolean =>
  (typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    (typeof AudioContext !== 'undefined' ||
      typeof (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext !== 'undefined') &&
    typeof AudioWorkletNode !== 'undefined') ||
  shouldUseNativeIOSMicrophone(microphonePriority);

const MAX_PERSISTED_ROOMS = 128;

const readPersistedAvailabilityMap = (userId: string): Map<string, boolean> => {
  const raw = getStorageItemSafe(getSafeLocalStorage(), dictationAvailabilityStorageKey(userId));
  if (!raw) return new Map();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return new Map();
    const entries = new Map<string, boolean>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') entries.set(key, value);
    }
    return entries;
  } catch {
    return new Map();
  }
};

const readPersistedDictationAvailability = (userId: string, roomId?: string): boolean | undefined =>
  readPersistedAvailabilityMap(userId).get(roomId ?? '');

const writePersistedDictationAvailability = (
  userId: string,
  roomId: string | undefined,
  value: boolean
): void => {
  const entries = readPersistedAvailabilityMap(userId);
  const roomKey = roomId ?? '';
  if (entries.get(roomKey) === value && entries.size <= MAX_PERSISTED_ROOMS) return;
  entries.delete(roomKey);
  entries.set(roomKey, value);
  while (entries.size > MAX_PERSISTED_ROOMS) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  setStorageItemSafe(
    getSafeLocalStorage(),
    dictationAvailabilityStorageKey(userId),
    JSON.stringify(Object.fromEntries(entries))
  );
};

/**
 * Resolves the MindRoom server for dictation and probes `/api/dictation/v1/status` using the
 * shared TTL cache:
 * - Follows the same server discovery model as `CallTranscription` (`useRoomMindroomServer`) and
 *   `ComputerSettings` (`useComputerApiUrls`): waits until `useRoomMindroomServer` settles
 *   (`!pending`), prefers the room's MindRoom server when available, and otherwise falls back to
 *   `useComputerApiUrls().urls[0]` (for human DMs or when `roomId` is omitted).
 * - Preserves `trustedServerOrigins` allowlist filtering whenever `mindroom.computers.apiUrl` or
 *   `mindroom.computers.trustedApiUrls` is set, requires OpenID token binding
 *   (`useOpenIdBinding() === true`) for discovered servers, respects explicit user disable
 *   (`preference === ''`) for the non-room fallback, and allows automatic server discovery on
 *   multi-tenant deployments that leave both deployment fields unset.
 * - A failed OpenID binding check for an eligible server preserves the mic without probing native
 *   speech while discovery retries.
 * - After a transient 503/network status failure, keeps the mic button visible and disabled
 *   for previously confirmed rooms or an unanswered advertised Matrix route. An unanswered
 *   room can use native speech instead if server dictation was never confirmed. The hook
 *   automatically retries with bounded exponential backoff (30 s -> 60 s -> 120 s -> 240 s -> 5 min),
 *   paused while hidden and resuming on `visibilitychange`, `focus`, and `online`.
 */
export const useDictationServer = (roomId?: string): DictationServerInfo => {
  const mx = useMatrixClient();
  const userId = mx.getUserId() || undefined;
  const microphonePriority = useSettingValue(settingsAtom, 'iosMicrophonePriority');
  const supported = isDictationSupported(microphonePriority);
  const roomServer = useRoomMindroomServer(mx, roomId ?? '');
  const computerUrls = useComputerApiUrls();
  const roomRoute = supported && !roomServer.pending ? roomServer.transport : undefined;
  // A speculative Matrix route must not mask the user's existing HTTP fallback. Only a failed
  // hello (not an outage after discovery, or a refusal from the room's server) hands off to it.
  const needsFallback =
    !roomRoute ||
    (!roomRoute.directOrigin && readCachedDictationReason(roomRoute, roomId) === 'no-peer');
  const fallback =
    supported && !roomServer.pending && !roomRoute?.directOrigin
      ? directMindroomTransport(mx, computerUrls.urls[0])
      : undefined;
  const sessions = needsFallback && fallback ? fallback : roomRoute;
  const apiUrl = sessions?.directOrigin;
  const discoveryPending = roomServer.pending || (needsFallback && computerUrls.pending);
  const discoveryUnavailable = Boolean(
    (roomServer.unavailable && !apiUrl) || (needsFallback && computerUrls.unavailable && !fallback)
  );

  const [retryTick, setRetryTick] = useState(0);

  const cached = sessions ? readCachedDictationAvailability(sessions, roomId) : undefined;
  const [probed, setProbed] = useState<
    | {
        sessions: MindroomFetch;
        roomId: string | undefined;
        value: boolean;
        reason: DictationAvailabilityReason | undefined;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const primary = roomRoute ?? fallback;
    if (!primary) {
      if (
        supported &&
        userId &&
        !discoveryPending &&
        !discoveryUnavailable &&
        readPersistedDictationAvailability(userId, roomId) === true
      ) {
        writePersistedDictationAvailability(userId, roomId, false);
      }
      return undefined;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let removeListeners: (() => void) | undefined;

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const cleanup = () => {
      cancelled = true;
      clearRetryTimer();
      removeListeners?.();
      removeListeners = undefined;
    };

    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const attachTransientRecovery = (routes: readonly MindroomFetch[]) => {
      const nextRetryAt = () =>
        Math.min(...routes.map((route) => readCachedDictationRetryAt(route, roomId) ?? Infinity));
      if (!Number.isFinite(nextRetryAt())) return;

      const triggerRetry = () => {
        if (cancelled) return;
        cleanup();
        setRetryTick((tick) => tick + 1);
      };

      const armTimer = () => {
        clearRetryTimer();
        if (cancelled || !isVisible()) return;
        const retryAt = nextRetryAt();
        if (!Number.isFinite(retryAt)) return;
        retryTimer = setTimeout(triggerRetry, Math.max(0, retryAt - Date.now()));
      };

      armTimer();

      const isRetryDue = () => Date.now() >= nextRetryAt();

      const cleanups: Array<() => void> = [];
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        const onVisibilityChange = () => {
          if (cancelled) return;
          if (!isVisible()) clearRetryTimer();
          else if (isRetryDue()) triggerRetry();
          else armTimer();
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
      }

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const onFocus = () => {
          if (cancelled || !isVisible()) return;
          if (isRetryDue()) triggerRetry();
        };
        const onOnline = () => {
          if (cancelled) return;
          routes.forEach((route) => expireTransientDictationCache(route, roomId));
          if (isVisible()) triggerRetry();
        };
        window.addEventListener('focus', onFocus);
        window.addEventListener('online', onOnline);
        cleanups.push(() => {
          window.removeEventListener('focus', onFocus);
          window.removeEventListener('online', onOnline);
        });
      }

      removeListeners = () => {
        cleanups.forEach((fn) => fn());
      };
    };

    const controller = new AbortController();
    const applyResult = (route: MindroomFetch, value: boolean) => {
      if (cancelled || controller.signal.aborted) return;
      const reason = readCachedDictationReason(route, roomId);
      setProbed({ sessions: route, roomId, value, reason });
      if (userId && !shouldRetryDictationProbe(reason))
        writePersistedDictationAvailability(userId, roomId, value);
      // A failed fallback is not a decision about the room's Matrix peer. Keep both
      // retryable on their existing backoffs, and expire both on reconnect.
      if (!value) attachTransientRecovery(route === primary ? [route] : [primary, route]);
    };
    const probe = async () => {
      const value = await probeDictationAvailability(primary, roomId, controller.signal);
      if (cancelled) return;
      if (
        fallback &&
        fallback !== primary &&
        readCachedDictationReason(primary, roomId) === 'no-peer'
      ) {
        applyResult(
          fallback,
          await probeDictationAvailability(fallback, roomId, controller.signal)
        );
      } else {
        applyResult(primary, value);
      }
    };
    void probe().catch(() => undefined);
    return () => {
      controller.abort();
      cleanup();
    };
  }, [
    discoveryUnavailable,
    retryTick,
    roomId,
    discoveryPending,
    roomRoute,
    fallback,
    supported,
    userId,
  ]);

  const matchedProbed =
    probed !== undefined && probed.sessions === sessions && probed.roomId === roomId
      ? probed
      : undefined;
  const settled =
    sessions !== undefined
      ? (cached ?? matchedProbed?.value)
      : discoveryPending
        ? undefined
        : false;
  let persistedTrue: boolean | undefined;
  const isPersistedTrue = () =>
    (persistedTrue ??= userId
      ? readPersistedDictationAvailability(userId, roomId) === true
      : false);
  const reason = sessions && (readCachedDictationReason(sessions, roomId) ?? matchedProbed?.reason);
  // An offline Settings server says nothing about the room's unanswered Matrix hello.
  const unansweredRoom =
    !!roomRoute?.hasMatrix &&
    !roomRoute.hasMatrixPeer &&
    (reason === 'no-peer' ||
      (reason === 'transient' && (needsFallback || roomRoute.matrixAdvertised)));
  const canProbeNative =
    supported &&
    !discoveryPending &&
    !discoveryUnavailable &&
    (sessions === undefined ||
      (settled === false && reason === 'unconfigured') ||
      (unansweredRoom && !roomServer.unavailable && !isPersistedTrue())) &&
    isNativeIOSAudioAvailable();
  const [nativeSpeech, setNativeSpeech] = useState<NativeIOSSpeechAvailability>();
  useEffect(() => {
    if (!canProbeNative) return undefined;
    let cancelled = false;
    void getNativeIOSSpeechAvailability().then(
      (availability) => {
        if (!cancelled) setNativeSpeech(availability);
      },
      () => undefined
    );
    return () => {
      cancelled = true;
    };
  }, [canProbeNative]);

  if (canProbeNative && nativeSpeech?.available) {
    return {
      available: true,
      confirmed: true,
      temporarilyUnavailable: false,
      mode: 'native-ios',
      nativeLocale: nativeSpeech.locale,
      apiUrl: undefined,
      roomId,
      sessions: undefined,
    };
  }
  const target = sessions && readDictationTargetKey(sessions, roomId);
  const matrix = pinnedMatrixTarget(target);
  let route: MindroomFetch | undefined;
  let originTargetKey: string | undefined;
  if (settled === true && sessions) {
    if (matrix) {
      const pinned = mindroomTransport(mx, { matrix });
      route = pinned;
      originTargetKey = pinned.key;
    } else {
      const directOrigin = resolveComputerApiUrl(target ?? apiUrl);
      route =
        isDirectOriginEligible(directOrigin) && sessions.directOrigin === directOrigin
          ? sessions
          : directMindroomTransport(mx, directOrigin);
      originTargetKey = route ? directOrigin : undefined;
    }
  }
  const confirmed = supported && route !== undefined;
  const temporarilyUnavailable =
    supported &&
    ((discoveryUnavailable && (sessions === undefined || settled === undefined)) ||
      (sessions !== undefined && settled !== true && shouldRetryDictationProbe(reason))) &&
    (isPersistedTrue() || (unansweredRoom && roomRoute.matrixAdvertised));
  const available = temporarilyUnavailable || (supported && (settled ?? isPersistedTrue()));

  return {
    available,
    confirmed,
    temporarilyUnavailable,
    mode: confirmed ? 'server' : undefined,
    apiUrl: matrix ? undefined : apiUrl,
    originTargetKey,
    roomId,
    sessions: route ?? sessions,
  };
};
