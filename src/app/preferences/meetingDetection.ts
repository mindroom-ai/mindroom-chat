import { atom, type WritableAtom } from 'jotai';
import { isRecord } from '../lib/isRecord';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../lib/state/userScopedAtomRegistry';

export type MeetingDetectionPreference = { enabled: boolean; roomId: string | null };

const OFF: MeetingDetectionPreference = { enabled: false, roomId: null };
const storeKey = (sessionId: string) => `meetingDetection:${sessionId}`;
export const isMeetingRoomId = (id: string) => /^![^\s\p{Cc}\p{Cf}]{1,254}$/u.test(id);
const readPreference = (key: string): MeetingDetectionPreference => {
  const value = getLocalStorageItem<unknown>(key, null);
  if (!isRecord(value)) return OFF;
  const { enabled, roomId } = value;
  return {
    enabled: enabled === true,
    roomId: typeof roomId === 'string' && isMeetingRoomId(roomId) ? roomId : null,
  };
};

const registry = createUserScopedAtomRegistry<
  WritableAtom<MeetingDetectionPreference, [MeetingDetectionPreference], void>
>({
  create: (sessionId) =>
    sessionId
      ? atomWithLocalStorage(storeKey(sessionId), readPreference, (key, value) => {
          setLocalStorageItem(key, value.enabled || value.roomId ? value : undefined);
        })
      : atom(OFF),
  getStorageKey: storeKey,
});

/** An opt-in and destination for this Matrix login on this Mac, never synced. */
export const getMeetingDetectionAtom = registry.getOrCreate;
export const clearMeetingDetectionStore = registry.clear;
