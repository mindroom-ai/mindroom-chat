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

export const recallSettingsKey = (session: string) =>
  getSessionScopedStorageKey(session, 'history-search-v1');

export const recallNoticeKey = (session: string) =>
  getSessionScopedStorageKey(session, 'history-search-notice-v1');

// The signed-in settings owner exists only after its chunk loads. Logout needs no reader
// to remove the key, but must retire any mounted reader's snapshot in the same turn.
let onClear: ((storageKey: string) => void) | undefined;
export const setRecallSettingsClearListener = (listener: (storageKey: string) => void) => {
  onClear = listener;
};

export const clearRecallSettings = (session: string) => {
  const storageKey = recallSettingsKey(session);
  try {
    localStorage.removeItem(storageKey);
    localStorage.removeItem(recallNoticeKey(session));
  } catch {
    /* Storage may be unavailable during logout. */
  }
  onClear?.(storageKey);
};
