import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { createSessionId } from '../matrix/session/sessions';
import { isRecord } from '../lib/isRecord';
import { randomUuid } from '../lib/randomUuid';
import { getSafeLocalStorage, getStorageItemSafe } from '../lib/safeLocalStorage';
import { validDimensions } from './recallProvider';
import {
  recallSettingsKey,
  setRecallSettingsClearListener,
  type RecallSettingsValue,
} from './recallSettingsStorage';

export type { RecallApproval, RecallSettingsValue } from './recallSettingsStorage';

const OFF: RecallSettingsValue = { mode: 'off' };
const KEYWORDS: RecallSettingsValue = { mode: 'keywords' };
// Unchosen uses the same mode as explicit Off, but has its own snapshot identity.
const DEFAULT_OFF: RecallSettingsValue = { mode: 'off' };
const LEGACY_UNCHOSEN = '{"mode":"keywords","unchosen":true}';
const NEEDS_REVIEW: RecallSettingsValue = { mode: 'keywords', review: true };
export const recallSessionId = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  return userId && baseUrl ? createSessionId(baseUrl, userId) : undefined;
};

const parseValue = (input: unknown): RecallSettingsValue => {
  if (!isRecord(input)) return OFF;
  if (input.mode === 'keywords') return input.review === true ? NEEDS_REVIEW : KEYWORDS;
  if (input.mode !== 'meaning' || !isRecord(input.approval)) return OFF;
  const {
    kind,
    signature,
    dimensions,
    destination,
    model,
    provider,
    tags,
    settings,
    admissionRoomId,
  } = input.approval;
  if (
    typeof signature !== 'string' ||
    !validDimensions(dimensions) ||
    typeof destination !== 'string' ||
    typeof model !== 'string' ||
    typeof provider !== 'string' ||
    !Array.isArray(tags) ||
    !tags.every((tag): tag is string => typeof tag === 'string')
  )
    return KEYWORDS;
  const info = { signature, dimensions, destination, model, provider, tags };
  if (kind === 'mindroom') {
    if (
      admissionRoomId !== undefined &&
      (typeof admissionRoomId !== 'string' || !admissionRoomId.startsWith('!'))
    )
      return KEYWORDS;
    return { mode: 'meaning', approval: { ...info, kind, admissionRoomId } };
  }
  if (
    kind !== 'custom' ||
    !isRecord(settings) ||
    typeof settings.endpoint !== 'string' ||
    typeof settings.model !== 'string' ||
    typeof settings.queryPrefix !== 'string' ||
    typeof settings.documentPrefix !== 'string' ||
    (settings.dimensions !== undefined && !validDimensions(settings.dimensions))
  )
    return KEYWORDS;
  const { endpoint, queryPrefix, documentPrefix } = settings;
  if (endpoint !== destination || settings.model !== model) return KEYWORDS;
  return {
    mode: 'meaning',
    approval: {
      ...info,
      kind,
      settings: {
        endpoint,
        model,
        queryPrefix,
        documentPrefix,
        dimensions: settings.dimensions,
        needsKey: settings.needsKey === true,
      },
    },
  };
};

const parse = (raw: string | null) => {
  let input: unknown;
  try {
    if (raw !== null) input = JSON.parse(raw);
  } catch {
    // Corrupt storage is not an unset preference.
  }
  const reserved = raw === LEGACY_UNCHOSEN;
  const value = raw === null || reserved ? DEFAULT_OFF : parseValue(input);
  const generation =
    isRecord(input) && value.mode !== 'off' && typeof input.keywordGeneration === 'string'
      ? input.keywordGeneration
      : undefined;
  const eraseKeywords = reserved || (isRecord(input) && input.mode === 'off');
  return { raw, value, generation, eraseKeywords };
};

const values = new Map<string, ReturnType<typeof parse>>();
const listeners = new Map<string, Set<() => void>>();
const publish = (storageKey: string) => listeners.get(storageKey)?.forEach((notify) => notify());
const consentRevisions = new Map<string, number>();
const retireConsent = (storageKey: string) => {
  if (listeners.has(storageKey))
    consentRevisions.set(storageKey, (consentRevisions.get(storageKey) ?? 0) + 1);
};
const onStorage = (event: StorageEvent) => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  // Retire the old approval identity even if another tab restored the same raw value.
  if (event.key === null) {
    values.clear();
    listeners.forEach((_, storageKey) => {
      retireConsent(storageKey);
      publish(storageKey);
    });
  } else {
    values.delete(event.key);
    // A sleeping tab can read Keywords for both events. Use Off to retire the old
    // runtime, but only the current preference may authorize storage work.
    if (
      listeners.has(event.key) &&
      (event.newValue === null || parse(event.newValue).value.mode === 'off')
    )
      retireConsent(event.key);
    publish(event.key);
  }
};
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);

const settingsRecord = (storageKey: string, raw: string | null) => {
  const old = values.get(storageKey);
  if (old?.raw === raw) return old;
  const record = parse(raw);
  values.set(storageKey, record);
  return record;
};

const readRecallSettingsCached = (session: string) => {
  const storageKey = recallSettingsKey(session);
  return settingsRecord(storageKey, localStorage.getItem(storageKey));
};

export const setRecallSettings = (session: string, value: RecallSettingsValue) => {
  const storageKey = recallSettingsKey(session);
  const raw = getStorageItemSafe(getSafeLocalStorage(), storageKey);
  const cached = settingsRecord(storageKey, raw);
  const generation =
    value.mode === 'off'
      ? undefined
      : cached.value.mode === 'off' || parse(raw).value.mode === 'off'
        ? randomUuid()
        : cached.generation;
  const remember = (raw: string | null) => {
    values.set(storageKey, {
      raw,
      value: value === DEFAULT_OFF ? OFF : value,
      generation,
      eraseKeywords: value.mode === 'off',
    });
    if (value.mode === 'off') retireConsent(storageKey);
    publish(storageKey);
  };
  const encoded = JSON.stringify({ ...value, keywordGeneration: generation });
  try {
    localStorage.setItem(storageKey, encoded);
  } catch (error) {
    if (value.mode !== 'meaning') remember(raw);
    throw error;
  }
  remember(encoded);
};

setRecallSettingsClearListener((storageKey) => {
  values.delete(storageKey);
  retireConsent(storageKey);
  publish(storageKey);
});

export const subscribeRecallSettings = (session: string | undefined, notify: () => void) => {
  if (!session) return () => undefined;
  const storageKey = recallSettingsKey(session);
  const group = listeners.get(storageKey) ?? new Set();
  group.add(notify);
  listeners.set(storageKey, group);
  return () => {
    group.delete(notify);
    if (!group.size) listeners.delete(storageKey);
  };
};

export function getRecallSettings(session?: string): RecallSettingsValue {
  try {
    return session ? readRecallSettingsCached(session).value : OFF;
  } catch {
    return OFF;
  }
}
export const recallUnchosen = (session?: string) => getRecallSettings(session) === DEFAULT_OFF;

// Only a stored explicit choice can open or rebind the durable keyword index.
export const recallKeywordConsent = (session: string) => {
  try {
    const { value, generation } = parse(localStorage.getItem(recallSettingsKey(session)));
    if (value.mode !== 'off') return generation ?? true;
  } catch {
    /* Inaccessible settings cannot authorize durable keywords. */
  }
  return undefined;
};

// null is Off; undefined is an enabled choice predating durable generations.
export const getRecallKeywordGeneration = (session?: string) => {
  try {
    const record = session ? readRecallSettingsCached(session) : undefined;
    return record && record.value.mode !== 'off' ? record.generation : null;
  } catch {
    return null;
  }
};

export const useRecallKeywordGeneration = (session?: string) =>
  useSyncExternalStore(
    useCallback((notify) => subscribeRecallSettings(session, notify), [session]),
    () => getRecallKeywordGeneration(session),
    () => null
  );

export const hasLegacyRecallReservation = (session: string) =>
  getStorageItemSafe(getSafeLocalStorage(), recallSettingsKey(session)) === LEGACY_UNCHOSEN;

export const shouldEraseRecallKeywords = (session: string) => {
  try {
    return readRecallSettingsCached(session).eraseKeywords;
  } catch {
    return false;
  }
};

export const useRecallSettings = (session?: string) =>
  useSyncExternalStore(
    useCallback((notify) => subscribeRecallSettings(session, notify), [session]),
    () => getRecallSettings(session),
    () => OFF
  );

export const getRecallConsentRevision = (session?: string) =>
  session ? (consentRevisions.get(recallSettingsKey(session)) ?? 0) : 0;

export const useRecallConsentRevision = (session?: string) =>
  useSyncExternalStore(
    useCallback((notify) => subscribeRecallSettings(session, notify), [session]),
    () => getRecallConsentRevision(session),
    () => 0
  );
