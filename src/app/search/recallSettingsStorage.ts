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
const publish = (session: string) => listeners.get(session)?.forEach((notify) => notify());

/** Only the feature supplies a parser; logout just clears the saved snapshot. */
export const readRecallSettingsCached = (
  session: string,
  parse: (raw: string | null) => RecallSettingsValue
): RecallSettingsValue => {
  const raw = localStorage.getItem(key(session));
  const old = values.get(session);
  if (old?.raw === raw) return old.value;
  const value = parse(raw);
  values.set(session, { raw, value });
  return value;
};

export const storeRecallSettings = (session: string, value: RecallSettingsValue) => {
  const raw = JSON.stringify(value);
  localStorage.setItem(key(session), raw);
  values.set(session, { raw, value });
  publish(session);
};

export const clearRecallSettings = (session: string) => {
  try {
    localStorage.removeItem(key(session));
  } catch {
    /* Storage may be unavailable during logout. */
  }
  values.delete(session);
  publish(session);
};

export const subscribeRecallSettings = (session: string | undefined, notify: () => void) => {
  if (!session) return () => undefined;
  const group = listeners.get(session) ?? new Set();
  group.add(notify);
  listeners.set(session, group);
  const storage = (event: StorageEvent) => {
    if (!event.key || event.key === key(session)) notify();
  };
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener('storage', storage);
    group.delete(notify);
    if (!group.size) listeners.delete(session);
  };
};
