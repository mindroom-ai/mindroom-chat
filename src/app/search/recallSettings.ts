import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { createSessionId } from '../matrix/session/sessions';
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
const NEEDS_REVIEW: RecallSettingsValue = { mode: 'keywords', review: true };
export const recallSessionId = (mx: MatrixClient) => {
  const userId = mx.getUserId();
  const baseUrl = mx.getHomeserverUrl();
  return userId && baseUrl ? createSessionId(baseUrl, userId) : undefined;
};

const parse = (raw: string | null): RecallSettingsValue => {
  if (raw === null) return KEYWORDS;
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
      return OFF;
    const info = { signature, dimensions, destination, model, provider, tags };
    if (kind === 'mindroom') {
      if (
        admissionRoomId !== undefined &&
        (typeof admissionRoomId !== 'string' || !admissionRoomId.startsWith('!'))
      )
        return OFF;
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
      return OFF;
    const { endpoint, queryPrefix, documentPrefix } = settings;
    if (endpoint !== destination || settings.model !== model) return OFF;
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
const retire = (storageKey: string, removed: boolean) => {
  // A live reader must distinguish a removed setting from one that never existed.
  if (removed) values.set(storageKey, { raw: null, value: OFF });
  else values.delete(storageKey);
  publish(storageKey);
};
const onStorage = (event: StorageEvent) => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  // Even an identical later approval must get a fresh identity.
  if (event.key === null) {
    values.clear();
    listeners.forEach((_, storageKey) => retire(storageKey, true));
  } else if (listeners.has(event.key) || values.has(event.key)) {
    retire(event.key, event.newValue === null);
  }
};

const readRecallSettingsCached = (session: string): RecallSettingsValue => {
  const storageKey = recallSettingsKey(session);
  const raw = localStorage.getItem(storageKey);
  const old = values.get(storageKey);
  if (old?.raw === raw) return old.value;
  const value = parse(raw);
  values.set(storageKey, { raw, value });
  return value;
};

const storeRecallSettings = (session: string, value: RecallSettingsValue) => {
  const storageKey = recallSettingsKey(session);
  const raw = JSON.stringify(value);
  localStorage.setItem(storageKey, raw);
  values.set(storageKey, { raw, value });
  publish(storageKey);
};

setRecallSettingsClearListener((storageKey) => {
  try {
    // Also revoke in memory if storage allows reads but refused the removal.
    values.set(storageKey, { raw: localStorage.getItem(storageKey), value: OFF });
  } catch {
    retire(storageKey, true);
    return;
  }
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
  if (!session) return OFF;
  try {
    return readRecallSettingsCached(session);
  } catch {
    return OFF;
  }
}
export const setRecallSettings = (session: string, value: RecallSettingsValue) =>
  storeRecallSettings(session, value);

export const useRecallSettings = (session?: string) =>
  useSyncExternalStore(
    useCallback((notify) => subscribeRecallSettings(session, notify), [session]),
    () => getRecallSettings(session),
    () => OFF
  );
