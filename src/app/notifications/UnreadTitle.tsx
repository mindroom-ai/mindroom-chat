import { App as NativeApp } from '@capacitor/app';
import { useEffect, useEffectEvent, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { desktopBridge } from '../lib/nativeShell';
import { useClientStartupContext } from '../matrix/ClientStartupContext';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../matrix/hooks/useServerSyncApplied';
import type { RoomToUnread } from '../matrix/types/room';
import {
  isNativeNotificationsAvailable,
  setNativeNotificationBadgeCount,
} from '../native/nativeNotifications';
import { navigationRoomToUnreadAtom } from './navigationUnread';

/** Notifications across the rooms the navigation shows; Space entries only repeat their rooms. */
export const countRoomNotifications = (roomToUnread: RoomToUnread): number => {
  let total = 0;
  roomToUnread.forEach((unread) => {
    if (!unread.from) total += unread.total;
  });
  return total;
};

/** The page title with the notification count in front, as browser tabs show it. */
export const titleWithCount = (base: string, count: number): string =>
  count > 0 ? `(${count > 99 ? '99+' : count}) ${base}` : base;

/**
 * Puts the account's notification count in the page title, so a background tab shows that
 * messages wait. The title the page had when this mounted comes back on unmount.
 */
export function UnreadTitleFeature() {
  const count = countRoomNotifications(useAtomValue(navigationRoomToUnreadAtom));
  const base = useRef<string>(undefined);
  const { hasCompletedInitialSync } = useClientStartupContext();

  useEffect(() => {
    base.current = document.title;
    return () => {
      if (base.current !== undefined) document.title = base.current;
      desktopBridge()?.setBadge(0);
    };
  }, []);

  useEffect(() => {
    if (base.current !== undefined) document.title = titleWithCount(base.current, count);
    desktopBridge()?.setBadge(count);
  }, [count]);

  return hasCompletedInitialSync && isNativeNotificationsAvailable() ? (
    <NativeUnreadBadge count={count} />
  ) : null;
}

function NativeUnreadBadge({ count }: { count: number }) {
  const client = useMatrixClient();
  // A saved sync can open the shell, but its count must not overwrite a newer push badge.
  const serverSyncApplied = useServerSyncApplied(client);
  const syncNativeBadge = useEffectEvent(() => {
    void setNativeNotificationBadgeCount(count).catch(() => undefined);
  });

  useEffect(() => {
    if (serverSyncApplied) syncNativeBadge();
  }, [count, serverSyncApplied]);

  useEffect(() => {
    if (!serverSyncApplied) return undefined;
    let disposed = false;
    // A background push can change the iOS badge without changing the visible count.
    const handle = NativeApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive && !disposed) syncNativeBadge();
    }).catch(() => undefined);
    return () => {
      disposed = true;
      void handle.then((listener) => listener?.remove()).catch(() => undefined);
    };
  }, [serverSyncApplied]);

  return null;
}
