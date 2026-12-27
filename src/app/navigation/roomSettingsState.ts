import { atom, type createStore } from 'jotai';
import type { ResolvedDestination } from '../destinations/destinationRegistry';
import { RoomSettingsPage } from '../preferences/roomSettingDefinitions';

export { RoomSettingsPage } from '../preferences/roomSettingDefinitions';

/**
 * The room or space to show and the page to open on. `request` counts the requests while the
 * dialog stays open, so each opens its page.
 */
export type RoomSettingsState = {
  roomId: string;
  page?: RoomSettingsPage;
  request: number;
  initialSetting?: string;
};

/** The room or space whose settings dialog is open, if any. */
export const roomSettingsAtom = atom<RoomSettingsState | undefined>(undefined);

/** Space settings have no conversation panels, thread pages, or MindRoom page. */
export const canOpenSpaceRoomSettings = (target: ResolvedDestination, threadId?: string): boolean =>
  target.id === 'room/settings' ||
  (target.definition.kind === 'room_settings_page' &&
    !threadId &&
    target.id !== 'room/settings/mindroom');

/** Focus is local renderer state, never an update to the room. */
export function openRoomSettingsDestination(
  store: ReturnType<typeof createStore>,
  roomId: string,
  target: ResolvedDestination
): boolean {
  if (
    target.definition.kind !== 'room_settings_root' &&
    target.definition.kind !== 'room_settings_page'
  )
    return false;
  const page = Object.values(RoomSettingsPage).find(
    (value) => target.id === `room/settings/${value}`
  );
  store.set(roomSettingsAtom, (previous) => ({
    roomId,
    page,
    request: (previous?.request ?? 0) + 1,
    initialSetting: target.params.setting,
  }));
  return true;
}
