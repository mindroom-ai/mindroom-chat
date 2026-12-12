import { pluginPanelWidthStorageKey } from '../../preferences/accountStorageKeys';

export const roomFilesWidthStorageKey = (userId: string) =>
  pluginPanelWidthStorageKey(userId, 'room-files');
