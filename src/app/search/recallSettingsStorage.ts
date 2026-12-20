import { getSessionScopedStorageKey } from '../matrix/session/sessions';
import type { CustomRecallSettings } from './recallDirect';
import type { RecallPin, RecallProviderInfo } from './recallProvider';

export type RecallApproval = RecallPin &
  RecallProviderInfo &
  (
    | { kind: 'mindroom'; admissionRoomId?: string }
    | { kind: 'custom'; settings: CustomRecallSettings }
  );
export type RecallSettingsValue =
  | { mode: 'off' }
  | { mode: 'keywords'; review?: true }
  | { mode: 'meaning'; approval: RecallApproval };

const key = (session: string) => getSessionScopedStorageKey(session, 'history-search-v1');
const values = new Map<string, { raw: string | null; value: RecallSettingsValue }>();
const listeners = new Map<string, Set<() => void>>();
const publish = (storageKey: string) => listeners.get(storageKey)?.forEach((notify) => notify());
const onStorage = (event: StorageEvent) => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  // The latest raw value may match the old value after a revoke and reapproval.
  // Retire the old approval identity once, before any subscriber reads the new snapshot.
  if (event.key === null) {
    values.clear();
    listeners.forEach((_, storageKey) => publish(storageKey));
  } else {
    values.delete(event.key);
    publish(event.key);
  }
};

/** Only the feature supplies a parser; logout just clears the saved snapshot. */
export const readRecallSettingsCached = (
  session: string,
  parse: (raw: string | null) => RecallSettingsValue
): RecallSettingsValue => {
  const storageKey = key(session);
  const raw = localStorage.getItem(storageKey);
  const old = values.get(storageKey);
  if (old?.raw === raw) return old.value;
  const value = parse(raw);
  values.set(storageKey, { raw, value });
  return value;
};

export const storeRecallSettings = (session: string, value: RecallSettingsValue) => {
  const storageKey = key(session);
  const raw = JSON.stringify(value);
  localStorage.setItem(storageKey, raw);
  values.set(storageKey, { raw, value });
  publish(storageKey);
};

export const clearRecallSettings = (session: string) => {
  const storageKey = key(session);
  try {
    localStorage.removeItem(storageKey);
  } catch {
    /* Storage may be unavailable during logout. */
  }
  values.delete(storageKey);
  publish(storageKey);
};

export const subscribeRecallSettings = (session: string | undefined, notify: () => void) => {
  if (!session) return () => undefined;
  const storageKey = key(session);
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
