import { useState } from 'react';
import { Box, Text } from 'folds';
import { useMatch } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getMxIdLocalPart } from '../../lib/matrixIds';
import { openReportedAccountApp, type DesktopProfilesBridge } from '../../lib/desktopBridge';
import { setActiveSession, type StoredSession } from '../../matrix/session/sessions';
import { useSessionStore } from '../../matrix/session/useSessionStore';
import { LOGIN_PATH } from '../../routes/paths';
import { KitButton } from '../../ui/kit/Button';

/** Retained desktop logins remain selectable even when server discovery fails. */
export default function DesktopStoredLogins({ profiles }: { profiles?: DesktopProfilesBridge }) {
  const { t } = useTranslation();
  const login = useMatch(LOGIN_PATH);
  const { activeSessionId, sessions } = useSessionStore();
  const [state, setState] = useState<'switching' | 'failed'>();
  if (!login || activeSessionId || !sessions.length) return null;

  const choose = (session: StoredSession) => {
    setState('switching');
    // AuthLayout handles the ordinary redirect once a session becomes active here.
    void (profiles ? openReportedAccountApp(profiles, session) : Promise.resolve(false))
      .then((opened) =>
        setState(opened || setActiveSession(session.sessionId) ? undefined : 'failed')
      )
      .catch(() => setState('failed'));
  };
  return (
    <Box direction="Column" gap="200" alignItems="Center">
      {sessions.map((session) => (
        <KitButton
          key={session.sessionId}
          onClick={() => void choose(session)}
          disabled={state === 'switching'}
        >
          {t('accountsRail.switchAria', {
            name:
              session.lastKnownDisplayName || getMxIdLocalPart(session.userId) || session.userId,
            userId: session.userId,
          })}
        </KitButton>
      ))}
      {state === 'failed' && <Text role="alert">{t('accountSwitcher.actionError')}</Text>}
    </Box>
  );
}
