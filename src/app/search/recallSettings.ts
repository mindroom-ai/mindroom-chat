import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { createSessionId } from '../matrix/session/sessions';
import { isRecord } from '../lib/isRecord';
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
const DEFAULT_KEYWORDS: RecallSettingsValue = { mode: 'keywords' };
const UNCHOSEN = JSON.stringify({ mode: 'keywords', unchosen: true });
const NEEDS_REVIEW: RecallSettingsValue = { mode: 'keywords', review: true };
export const recallSessionId = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  return userId && baseUrl ? createSessionId(baseUrl, userId) : undefined;
};

const parse = (raw: string | null): RecallSettingsValue => {
  if (raw === null || raw === UNCHOSEN) return DEFAULT_KEYWORDS;
  try {
    const input: unknown = JSON.parse(raw);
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
  } catch {
    return OFF;
  }
};

const values = new Map<string, { raw: string | null; value: RecallSettingsValue }>();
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
      (event.newValue === null || parse(event.newValue).mode === 'off')
    )
      retireConsent(event.key);
    publish(event.key);
  }
};
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);

const readRecallSettingsCached = (session: string): RecallSettingsValue => {
  const storageKey = recallSettingsKey(session);
  const raw = localStorage.getItem(storageKey);
  const old = values.get(storageKey);
  if (old?.raw === raw) return old.value;
  const value = parse(raw);
  values.set(storageKey, { raw, value });
  return value;
};

export const setRecallSettings = (session: string, value: RecallSettingsValue) => {
  const storageKey = recallSettingsKey(session);
  const remember = (raw: string | null) => {
    values.set(storageKey, { raw, value: value === DEFAULT_KEYWORDS ? KEYWORDS : value });
    if (value.mode === 'off') retireConsent(storageKey);
    publish(storageKey);
  };
  const encoded = JSON.stringify(value);
  try {
    localStorage.setItem(storageKey, encoded);
  } catch (error) {
    if (value.mode !== 'meaning') remember(getStorageItemSafe(getSafeLocalStorage(), storageKey));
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
    return session ? readRecallSettingsCached(session) : OFF;
  } catch {
    return OFF;
  }
}
export const recallUnchosen = (session?: string) => getRecallSettings(session) === DEFAULT_KEYWORDS;

// The default and an in-memory fallback on a refused write cannot reopen a closed cache gate.
export const recallKeywordsPersisted = (session: string) => {
  try {
    const persisted = parse(localStorage.getItem(recallSettingsKey(session)));
    return persisted !== DEFAULT_KEYWORDS && persisted.mode !== 'off';
  } catch {
    return false;
  }
};

export const reserveRecallOptOut = (session: string) => {
  if (!recallUnchosen(session)) return false;
  try {
    const key = recallSettingsKey(session);
    if (localStorage.getItem(key) === null) localStorage.setItem(key, UNCHOSEN);
    return true;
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
