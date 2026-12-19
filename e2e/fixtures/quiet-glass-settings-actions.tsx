import { getDefaultStore } from 'jotai';
import { createClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { BrowserRouter } from 'react-router-dom';
import { AccountDeactivation } from '../../src/app/account/settings/AccountDeactivation';
import { ConnectionsShortcutTile } from '../../src/app/connections/ConnectionsShortcutTile';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { ServerConfigsLoader } from '../../src/app/matrix/ServerConfigsLoader';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { archivedRoomsAtom } from '../../src/app/matrix/state/archivedRooms';
import { allRoomsAtom } from '../../src/app/matrix/state/roomList';
import { ArchivedRooms } from '../../src/app/rooms/archive/ArchivedRoomsPage';
import { Appearance } from '../../src/app/settings/pages/Appearance';
import { usePageZoom } from '../../src/app/theme/usePageZoom';
import { AdvancedFold } from '../../src/app/ui/settings/AdvancedFold';
import {
  SettingsBreadcrumbRoot,
  SettingsPageFrame,
} from '../../src/app/ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../src/app/ui/settings/SettingsSection';

const userId = '@fixture:example.invalid';
const client = createClient({ baseUrl: location.origin, userId, store: new MemoryStore() });
const store = getDefaultStore();
const rooms = ['AlderNotebookWithAnUnbrokenNameForSettings', 'Birch'].map((name) => {
  const room = new Room(`!${name.toLowerCase()}:example.invalid`, client, userId);
  room.name = name;
  room.addAccountData([
    new MatrixEvent({ type: 'io.mindroom.archived', content: { archived: true } }),
  ]);
  client.store.storeRoom(room);
  return room.roomId;
});
store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
store.set(archivedRoomsAtom, new Set(rooms));

const { dataset } = document.documentElement;
const record = (action: string) => {
  dataset.settingsAction = `${dataset.settingsAction ?? ''}${action};`;
};
client.setRoomAccountData = () => {
  record('restore');
  // Without a sync echo, Restore stays pending while its neighbor is tapped.
  return Promise.resolve({});
};
const noop = () => undefined;
installOverlayFocus();

export function SettingsActions({ page }: { page: string | null }) {
  const size = useScreenSize();
  usePageZoom();
  return (
    <MatrixClientProvider value={client}>
      <BrowserRouter>
        <ScreenSizeProvider value={size}>
          <SettingsBreadcrumbRoot value={{ id: 'settings-title', label: 'Settings' }}>
            <div data-settings-modal="" style={{ display: 'flex', blockSize: '100dvh' }}>
              {page === 'archive' ? (
                <ArchivedRooms requestClose={noop} onNavigate={() => record('open-room')} />
              ) : page === 'appearance' ? (
                <Appearance requestClose={noop} />
              ) : (
                <SettingsPageFrame title="Action examples" requestClose={noop}>
                  {page === 'account' ? (
                    <ServerConfigsLoader mx={client}>
                      {() => <AccountDeactivation />}
                    </ServerConfigsLoader>
                  ) : (
                    <AdvancedFold>
                      <SettingsSection>
                        <ConnectionsShortcutTile onOpen={() => record('connections')} />
                      </SettingsSection>
                    </AdvancedFold>
                  )}
                </SettingsPageFrame>
              )}
            </div>
          </SettingsBreadcrumbRoot>
        </ScreenSizeProvider>
      </BrowserRouter>
    </MatrixClientProvider>
  );
}
