import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { createSessionId, getSessionScopedStorageKey } from '../matrix/session/sessions';
import * as safeStorage from '../lib/safeLocalStorage';
import { isRecord } from '../lib/isRecord';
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
const NEEDS_REVIEW: RecallSettingsValue = { mode: 'keywords', review: true };
export const recallSessionId = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  return userId && baseUrl ? createSessionId(baseUrl, userId) : undefined;
};

const parse = (raw: string | null): RecallSettingsValue => {
  if (raw === null) return DEFAULT_KEYWORDS;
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
const refused = new Map<string, Exclude<RecallSettingsValue, { mode: 'meaning' }>>();
const listeners = new Map<string, Set<() => void>>();
const publish = (storageKey: string) => listeners.get(storageKey)?.forEach((notify) => notify());
const onStorage = (event: StorageEvent) => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  // The latest raw value may match the old value after a revoke and reapproval.
  // Retire the old approval identity once, before any subscriber reads the new snapshot.
  // A choice made in another tab is newer than one refused here.
  if (event.key === null) {
    values.clear();
    refused.clear();
    listeners.forEach((_, storageKey) => publish(storageKey));
  } else {
    values.delete(event.key);
    refused.delete(event.key);
    publish(event.key);
  }
};

const readRecallSettingsCached = (storageKey: string): RecallSettingsValue => {
  const raw = localStorage.getItem(storageKey);
  const old = values.get(storageKey);
  if (old?.raw === raw) return old.value;
  const value = parse(raw);
  values.set(storageKey, { raw, value });
  return value;
};

export const setRecallSettings = (session: string, value: RecallSettingsValue) => {
  const storageKey = recallSettingsKey(session);
  if (value.mode !== 'meaning')
    refused.set(storageKey, value === DEFAULT_KEYWORDS ? KEYWORDS : value);
  try {
    const raw = JSON.stringify(value);
    localStorage.setItem(storageKey, raw);
    refused.delete(storageKey);
    values.set(storageKey, { raw, value: value === DEFAULT_KEYWORDS ? KEYWORDS : value });
  } finally {
    publish(storageKey);
  }
};

setRecallSettingsClearListener((storageKey) => {
  values.delete(storageKey);
  refused.delete(storageKey);
  publish(storageKey);
});

export const subscribeRecallSettings = (session: string | undefined, notify: () => void) => {
  if (!session) return () => undefined;
  const storageKey = recallSettingsKey(session);
  if (!listeners.size) window.addEventListener('storage', onStorage);
  const group = listeners.get(storageKey) ?? new Set();
  group.add(notify);
  listeners.set(storageKey, group);
  return () => {
    group.delete(notify);
    if (!group.size) listeners.delete(storageKey);
    if (!listeners.size) {
      window.removeEventListener('storage', onStorage);
      values.clear();
    }
  };
};

export function getRecallSettings(session?: string): RecallSettingsValue {
  try {
    const key = session && recallSettingsKey(session);
    return key ? (refused.get(key) ?? readRecallSettingsCached(key)) : OFF;
  } catch {
    return OFF;
  }
}
export const recallUnchosen = (session?: string) => getRecallSettings(session) === DEFAULT_KEYWORDS;

export const canStoreOptOut = (session: string) => {
  const storage = safeStorage.getSafeLocalStorage();
  const key = getSessionScopedStorageKey(session, 'history-search-write-check-v1');
  const written = safeStorage.setStorageItemSafe(storage, key, JSON.stringify(KEYWORDS));
  return written && safeStorage.removeStorageItemSafe(storage, key);
};

export const useRecallSettings = (session?: string) =>
  useSyncExternalStore(
    useCallback((notify) => subscribeRecallSettings(session, notify), [session]),
    () => getRecallSettings(session),
    () => OFF
  );
