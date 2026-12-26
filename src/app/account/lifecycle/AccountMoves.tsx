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
import { hasStoredAccountDrafts } from '../../composer/roomInputDrafts';
import { hasCaptureJournal } from '../../composer/capture/captureJournal';
import { hasSavedVoiceDraft } from '../../composer/voice/savedVoiceDraft';
import { hasUnsentMessages } from '../../matrix/client/unsentMessages';
import { logoutStoredSession } from './initMatrix';
import { canRemoveMovedSession } from './movedSessionSafety';
import { waitForSessionClient } from './sessionClientLifetime';

const moveTarget = ({ account, moving }: ProfileRow, from: string) =>
  moving?.from === from && account && sameDesktopAccount(account, moving) ? account : undefined;

export function watchDesktopAccountMoves(bridge: DesktopBridge, profiles: DesktopProfilesBridge) {
  let stopped = false;
  let running = false;
  let requested = false;
  let reported = '';
  let previousCount = listSessions().length;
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
      const { moving } = row;
      if (moving?.from !== profiles.currentId) continue;
      const source = listSessions().find((stored) => sameDesktopAccount(stored, moving));
      if (!source || (moving.sourceLoginId && source.desktopMoveLoginId !== moving.sourceLoginId)) {
        await profiles.finishMove(row.id);
        continue;
      }
      const target = moveTarget(row, profiles.currentId);
      if (!target) continue;
      // Older pending moves were not bound to a login and cannot authorize removal.
      if (!moving.sourceLoginId) {
        await profiles.finishMove(row.id);
        continue;
      }
      if (source.sessionId === getActiveSession()?.sessionId || source.deviceId === target.deviceId)
        continue;
      await waitForSessionClient(source.sessionId);
      if (stopped || source.sessionId === getActiveSession()?.sessionId) continue;
      const { userId, sessionId } = source;
      const hasLocalDraftsOrMessages = () =>
        hasStoredAccountDrafts(userId) || hasUnsentMessages(userId);
      if (hasLocalDraftsOrMessages()) continue;
      if (!(await canRemoveMovedSession(source, target.deviceId)) || stopped) continue;
      const recordings = await Promise.all([
        hasSavedVoiceDraft(userId),
        hasCaptureJournal(userId),
        hasCaptureJournal(sessionId),
      ]);
      if (stopped || recordings.some(Boolean)) continue;
      // The other app may have signed out or switched accounts while the request was pending.
      const latest = await profiles.list();
      if (stopped || !latest.ok) continue;
      const current = latest.value.profiles.find(({ id }) => id === row.id);
      const currentTarget = current && moveTarget(current, profiles.currentId);
      if (
        current?.moving?.sourceLoginId !== moving.sourceLoginId ||
        !currentTarget ||
        !sameDesktopAccount(currentTarget, target) ||
        currentTarget.deviceId !== target.deviceId ||
        hasLocalDraftsOrMessages()
      )
        continue;
      try {
        await logoutStoredSession(source, { onlyIfInactive: true });
      } finally {
        if (
          !listSessions().some(
            ({ desktopMoveLoginId }) => desktopMoveLoginId === moving.sourceLoginId
          )
        ) {
          await profiles.finishMove(row.id);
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
