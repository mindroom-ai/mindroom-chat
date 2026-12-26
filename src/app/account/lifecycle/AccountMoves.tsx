import { useEffect } from 'react';
import {
  sameDesktopAccount,
  type DesktopBridge,
  type DesktopProfilesBridge,
} from '../../lib/desktopBridge';
import type { ProfileRow } from '../../desktop-profiles/useDesktopProfiles';
import {
  getActiveSession,
  listSessions,
  subscribeToSessionStore,
} from '../../matrix/session/sessions';
import { logoutStoredSession } from './initMatrix';
import { getStoredSessionEncryptionRisk } from './storedSessionEncryptionRisk';

const moveTarget = ({ account, moving }: ProfileRow, from: string) =>
  moving?.from === from && account && sameDesktopAccount(account, moving) ? account : undefined;

export function watchDesktopAccountMoves(bridge: DesktopBridge, profiles: DesktopProfilesBridge) {
  let stopped = false;
  let running = false;
  let requested = false;
  let reported = '';
  let previousCount = listSessions().length;
  const removedLocally = new Set<string>();
  const finish = async (id: string) => {
    // If clearing the move fails, retry only that write, not the removal of a re-added login.
    removedLocally.add(id);
    if ((await profiles.finishMove(id)).ok) removedLocally.delete(id);
  };
  const report = () => {
    const session = getActiveSession();
    const account = session
      ? { userId: session.userId, baseUrl: session.baseUrl, deviceId: session.deviceId }
      : null;
    const key = JSON.stringify(account);
    if (key === reported) return false;
    reported = key;
    void profiles.reportAccount(account).then(
      (result) => {
        if (!result.ok && reported === key) reported = '';
      },
      () => {
        if (reported === key) reported = '';
      }
    );
    return true;
  };
  const check = async () => {
    const result = await profiles.list();
    if (stopped || !result.ok) return;
    for (const row of result.value.profiles) {
      const target = moveTarget(row, profiles.currentId);
      if (!target) continue;
      const source = listSessions().find((stored) => sameDesktopAccount(stored, target));
      if (!source || removedLocally.has(row.id)) {
        await finish(row.id);
        continue;
      }
      if (source.sessionId === getActiveSession()?.sessionId || source.deviceId === target.deviceId)
        continue;
      if ((await getStoredSessionEncryptionRisk(source, target.deviceId)) !== 'none' || stopped)
        continue;
      // The other app may have signed out or switched accounts while the request was pending.
      const latest = await profiles.list();
      if (stopped || !latest.ok) continue;
      const current = latest.value.profiles.find(({ id }) => id === row.id);
      const currentTarget = current && moveTarget(current, profiles.currentId);
      if (
        !currentTarget ||
        !sameDesktopAccount(currentTarget, target) ||
        currentTarget.deviceId !== target.deviceId
      )
        continue;
      try {
        await logoutStoredSession(source, { onlyIfInactive: true });
      } finally {
        if (
          !listSessions().some(
            ({ sessionId, deviceId }) =>
              sessionId === source.sessionId && deviceId === source.deviceId
          )
        ) {
          await finish(row.id);
        }
      }
    }
  };
  const refresh = async () => {
    requested = true;
    if (running) return;
    running = true;
    while (requested && !stopped) {
      requested = false;
      await check().catch(() => undefined);
    }
    running = false;
  };
  const unsubscribe = bridge.onShellEvent((event) => {
    if (event.type === 'profiles-changed' || (event.type === 'window-focus' && event.focused)) {
      report();
      void refresh();
    }
  });
  const unsubscribeSessions = subscribeToSessionStore(() => {
    const count = listSessions().length;
    const removed = count < previousCount;
    previousCount = count;
    if (report() || removed) void refresh();
  });
  report();
  void refresh();
  return () => {
    stopped = true;
    unsubscribe();
    unsubscribeSessions();
  };
}

export default function AccountMoves({
  bridge,
  profiles,
}: {
  bridge: DesktopBridge;
  profiles: DesktopProfilesBridge;
}) {
  useEffect(() => watchDesktopAccountMoves(bridge, profiles), [bridge, profiles]);
  return null;
}
