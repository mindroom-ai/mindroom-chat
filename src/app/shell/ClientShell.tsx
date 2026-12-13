import type { ReactNode } from 'react';
import { SessionDiscoveryProvider } from '../matrix/SessionDiscoveryProvider';
import {
  RoomsNotificationPreferencesProvider,
  useRoomsNotificationPreferences,
} from '../matrix/hooks/useRoomsNotificationPreferences';
import { SettingsModalRenderer } from '../settings/SettingsModalRenderer';
import { RoomSettingsRenderer } from '../rooms/settings/RoomSettingsRenderer';
import { CreateRoomModalRenderer } from '../rooms/create/CreateRoomModal';
import { CreateSpaceModalRenderer } from '../spaces/create/CreateSpaceModal';
import { UserRoomProfileRenderer } from '../members/profile/UserRoomProfileRenderer';
import { CommandPaletteRenderer } from '../command-palette/CommandPaletteRenderer';
import { ShortcutRoot } from './shortcuts/ShortcutRoot';
import { EncryptionRecoveryPrompt } from '../account/encryption/EncryptionRecoveryPrompt';
import { RecoveryDialogRenderer } from '../account/encryption/RecoveryDialogRenderer';
import { IncomingVerificationRequests } from '../account/verification/IncomingVerificationRequests';
import { CallFeatures } from '../calls/CallFeatures';
import { ContextualTipNotice } from '../tour/ContextualTipNotice';
import { TourOffer } from '../tour/TourOffer';
import { TourRenderer } from '../tour/TourRenderer';
import { ClientInitStorageAtom } from './ClientInitStorageAtom';
import { ClientNonUIFeatures } from './ClientNonUIFeatures';
import { ModeratorGrantErrorNotice } from '../members/invite/ModeratorGrantErrorNotice';
import { DictationSendErrorNotice } from '../composer/dictation/DictationSendErrorNotice';
import { ThreadIgnoreUndoNotice } from '../threads/ignore/ThreadIgnoreUndoNotice';
import { ThreadResolveUndoNotice } from '../threads/tags/ThreadResolveUndoNotice';
import { DesktopAccessModalRenderer } from '../desktop-access/DesktopAccessModal';
import { IncomingPairInviteModal } from '../desktop-access/IncomingPairInviteModal';
import { MacAppOffer } from './MacAppOffer';
import { SkipToContent } from './SkipToContent';

/** Per-account state the signed-in pages share, the global dialogs, and calls. */
export function ClientShell({ children }: { children: ReactNode }) {
  const notificationPreferences = useRoomsNotificationPreferences();

  return (
    <SessionDiscoveryProvider>
      <ClientInitStorageAtom>
        <RoomsNotificationPreferencesProvider value={notificationPreferences}>
          <ClientNonUIFeatures />
          <SkipToContent />
          {children}
          <SettingsModalRenderer />
          <DesktopAccessModalRenderer />
          <IncomingPairInviteModal />
          <RoomSettingsRenderer />
          <CreateRoomModalRenderer />
          <CreateSpaceModalRenderer />
          <CommandPaletteRenderer />
          <ShortcutRoot />
          <UserRoomProfileRenderer />
          <IncomingVerificationRequests />
          <RecoveryDialogRenderer />
          <EncryptionRecoveryPrompt />
          <TourOffer />
          <ContextualTipNotice />
          <ModeratorGrantErrorNotice />
          <DictationSendErrorNotice />
          <ThreadIgnoreUndoNotice />
          <ThreadResolveUndoNotice />
          <MacAppOffer />
          <TourRenderer />
          <CallFeatures />
        </RoomsNotificationPreferencesProvider>
      </ClientInitStorageAtom>
    </SessionDiscoveryProvider>
  );
}
