import { useOpenDestination } from '../navigation/destinationContext';
import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { KnownMembership, type MatrixClient } from 'matrix-js-sdk';
import InviteSound from '../../../public/sound/invite.ogg';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import { useSetting } from '../preferences/useSetting';
import { allInvitesAtom } from '../matrix/state/inviteList';
import { settingsAtom } from '../preferences/settings';
import { desktopBridge } from '../lib/nativeShell';
import { playChime } from './playChime';
import { forgetNotified, raiseOnce } from './notifiedOnce';
import { MESSAGE_NOTIFY_MAX_AGE_MS } from './messageNotificationRules';
import { matchesEnum } from '../lib/matchesEnum';

const inviteKey = (roomId: string) => `invite:${roomId}`;

const invitedRoomIds = (mx: MatrixClient): string[] =>
  mx
    .getRooms()
    .filter((room) => matchesEnum(room.getMyMembership(), KnownMembership.Invite))
    .map((room) => room.roomId);

/**
 * Chimes and shows a system notification for each new invite. The shell binds the list before
 * mounting this for an account. Invites already present or caught up by the first server sync
 * are not new. One tab announces each invite; the claim lasts until the invite leaves the list
 * or until as much time has passed as a message may take to notify.
 */
export function InviteNotifications() {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const openDestination = useOpenDestination();
  const openDestinationRef = useRef(openDestination);
  openDestinationRef.current = openDestination;
  const invites = useAtomValue(allInvitesAtom);
  const [showNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [notificationSounds] = useSetting(settingsAtom, 'isNotificationSounds');
  const synced = useServerSyncApplied(client);
  const seen = useRef<Set<string>>(new Set());

  // React can render the last catch-up invites and the first server sync together.
  useEffect(() => {
    if (synced) invitedRoomIds(client).forEach((roomId) => seen.current.add(roomId));
  }, [client, synced]);

  useEffect(() => {
    const current = new Set(invites);
    const userId = client.getUserId() ?? '';
    // A room that left the list can invite again later, and then it is new again.
    const left = [...seen.current].filter((roomId) => !current.has(roomId));
    if (left.length > 0) forgetNotified(userId, left.map(inviteKey));
    const added = invites.filter((roomId) => !seen.current.has(roomId));
    seen.current = current;
    if (!synced || added.length === 0) return;

    raiseOnce(
      userId,
      added.map(inviteKey),
      (claimed) => {
        if (notificationSounds) playChime(InviteSound).catch(() => undefined);
        const SystemNotification = typeof window === 'undefined' ? undefined : window.Notification;
        if (showNotifications && SystemNotification?.permission === 'granted') {
          const note = new SystemNotification(t('mindroomUi.notifications.invitation.title'), {
            body: t('mindroomUi.notifications.invitation.body', { count: claimed.length }),
            silent: true,
          });
          note.onclick = () => {
            void desktopBridge()
              ?.showMainWindow()
              ?.catch(() => undefined);
            window.focus();
            note.close();
            openDestinationRef.current({ destination: 'page/activity/invites' });
          };
        }
      },
      MESSAGE_NOTIFY_MAX_AGE_MS
    );
  }, [client, invites, notificationSounds, showNotifications, synced, t]);

  return null;
}
