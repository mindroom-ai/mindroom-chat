import { atom } from 'jotai';
import type { RoomSettingsPage } from '../preferences/roomSettingDefinitions';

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
