import { useState } from 'react';
import { Box, Text } from 'folds';
import { useMatch, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getMxIdLocalPart } from '../../lib/matrixIds';
import type { DesktopProfilesBridge } from '../../lib/desktopBridge';
import { openReportedAccountApp } from '../../desktop-profiles/openReportedAccountApp';
import { setActiveSession, type StoredSession } from '../../matrix/session/sessions';
import { useSessionStore } from '../../matrix/session/useSessionStore';
import { LOGIN_PATH } from '../../routes/paths';
import { KitButton } from '../../ui/kit/Button';
import { finishSignIn } from './completeSession';

/** Retained desktop logins remain selectable even when server discovery fails. */
export default function DesktopStoredLogins({ profiles }: { profiles?: DesktopProfilesBridge }) {
  const { t } = useTranslation();
  const login = useMatch(LOGIN_PATH);
  const navigate = useNavigate();
  const { activeSessionId, sessions } = useSessionStore();
  const [state, setState] = useState<'switching' | 'failed'>();
  if (!login || activeSessionId || !sessions.length) return null;

  const choose = (session: StoredSession) => {
    setState('switching');
    void (profiles ? openReportedAccountApp(profiles, session) : Promise.resolve(false))
      .then((opened) => {
        const resumed = !opened && setActiveSession(session.sessionId);
        if (resumed) finishSignIn(navigate);
        setState(opened || resumed ? undefined : 'failed');
      })
      .catch(() => setState('failed'));
  };
  return (
    <Box direction="Column" gap="200" alignItems="Center" style={{ inlineSize: '100%' }}>
      {sessions.map((session) => (
        <KitButton
          key={session.sessionId}
          onClick={() => choose(session)}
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
