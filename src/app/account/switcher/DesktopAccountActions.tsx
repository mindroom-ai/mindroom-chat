import type { ComponentProps } from 'react';
import { Avatar, Icon, Icons, Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import { useClientConfig } from '../../config/useClientConfig';
import {
  desktopAccountApp,
  sameDesktopAccount,
  type DesktopAccountIdentity,
  type DesktopBridge,
  type DesktopProfilesBridge,
} from '../../lib/desktopBridge';
import { getMxIdServer } from '../../lib/matrixIds';
import { openDesktopProfiles } from '../../desktop-profiles/desktopProfilesModal';
import { useDesktopProfiles } from '../../desktop-profiles/useDesktopProfiles';
import type { StoredSession } from '../../matrix/session/sessions';
import { TooltipProvider } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { AccountMenu, AccountMenuRow } from './AccountMenu';
import { AccountSwitcher } from './AccountSwitcher';
import * as css from './AccountMenu.css';

type DesktopProps = { bridge: DesktopBridge; profiles: DesktopProfilesBridge };

export function separateAppServer(
  { userId, baseUrl }: DesktopAccountIdentity,
  homeservers: readonly string[] = []
) {
  const normalize = (name: string) => name.replace(/\/+$/, '').toLowerCase();
  const domain = getMxIdServer(userId)?.toLowerCase();
  const host = baseUrl.match(/^https?:\/\/([^/]+)/i)?.[1]?.toLowerCase();
  return (
    homeservers.find((name) => normalize(name) === domain) ??
    homeservers.find((name) => [normalize(baseUrl), host].includes(normalize(name))) ??
    baseUrl
  );
}

export function DesktopAccountMenu({
  bridge,
  profiles,
  onError,
  sessions,
  ...props
}: DesktopProps &
  ComponentProps<typeof AccountMenu> & { onError: () => void; sessions: StoredSession[] }) {
  const { t } = useTranslation();
  const { homeserverList } = useClientConfig();
  const { list } = useDesktopProfiles(bridge, profiles);
  const open = (action: () => ReturnType<DesktopProfilesBridge['open']>) => {
    props.onClose();
    void action().then((result) => {
      if (!result.ok) onError();
    }, onError);
  };
  const openAccount = async (session: StoredSession, displayName: string) =>
    profiles.openAccount({
      userId: session.userId,
      baseUrl: session.baseUrl,
      server: separateAppServer(session, homeserverList),
      name: displayName.trim().slice(0, 80) || session.userId.slice(0, 80),
      iconPng: await import('./separateAppAvatar')
        .then(({ separateAppAvatar }) => separateAppAvatar(session))
        .catch(() => undefined),
    });
  return (
    <AccountMenu
      {...props}
      opensElsewhere={({ session }) =>
        !!desktopAccountApp(list?.profiles, profiles.currentId, session)
      }
      separateAction={({ session, displayName }) => {
        const label = t('featureUi.desktopProfiles.openAccountAria', { name: displayName });
        return (
          <TooltipProvider position="Bottom" tooltip={<Tooltip>{label}</Tooltip>}>
            {(ref) => (
              <IconButton
                ref={ref}
                role="menuitem"
                size="400"
                radii="300"
                variant="Surface"
                aria-label={label}
                onClick={() => open(() => openAccount(session, displayName))}
              >
                <Icon src={Icons.External} size="100" aria-hidden />
              </IconButton>
            )}
          </TooltipProvider>
        );
      }}
      elsewhere={list?.profiles.map(({ id, account, openedFor, name, previewDataUrl }) => {
        const identity = account ?? openedFor;
        if (
          id === profiles.currentId ||
          (id === 'default' && !account) ||
          (identity && sessions.some((session) => sameDesktopAccount(session, identity)))
        )
          return null;
        return (
          <AccountMenuRow
            key={id}
            name={name}
            userId={identity?.userId}
            onClick={() => open(() => profiles.open(id))}
            before={
              <Avatar className={css.Avatar} radii="Pill">
                <img
                  src={previewDataUrl}
                  alt=""
                  style={{ inlineSize: '100%', blockSize: '100%' }}
                />
              </Avatar>
            }
          />
        );
      })}
    />
  );
}

export function DesktopAccountSwitcher({
  bridge,
  profiles,
  ...props
}: DesktopProps & ComponentProps<typeof AccountSwitcher>) {
  const { t } = useTranslation();
  const { list } = useDesktopProfiles(bridge, profiles);
  return (
    <AccountSwitcher
      {...props}
      accountNote={(session) =>
        desktopAccountApp(list?.profiles, profiles.currentId, session)
          ? t('featureUi.desktopProfiles.accountCopy')
          : undefined
      }
      separateApps={
        <KitButton onClick={(event) => openDesktopProfiles(event.currentTarget)}>
          {t('featureUi.desktopProfiles.manage')}
        </KitButton>
      }
    />
  );
}
