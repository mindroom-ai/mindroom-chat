import type { ComponentProps } from 'react';
import { Avatar, Box, Icon, Icons, Text, Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  sameDesktopAccount,
  type DesktopBridge,
  type DesktopProfilesBridge,
} from '../../lib/desktopBridge';
import { openDesktopProfiles } from '../../desktop-profiles/desktopProfilesModal';
import { SeparateAppsList } from '../../desktop-profiles/SeparateAppsList';
import { useDesktopProfiles } from '../../desktop-profiles/useDesktopProfiles';
import { bindDesktopMoveLogin, type StoredSession } from '../../matrix/session/sessions';
import { TooltipProvider } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { SheetScrollArea } from '../../ui/DialogChrome';
import { AccountMenu, AccountMenuRow } from './AccountMenu';
import { AccountSwitcher } from './AccountSwitcher';
import * as css from './AccountMenu.css';

type DesktopProps = { bridge: DesktopBridge; profiles: DesktopProfilesBridge };

async function openSeparateApp(
  profiles: DesktopProfilesBridge,
  session: StoredSession,
  name: string
) {
  const sourceLoginId = bindDesktopMoveLogin(session);
  if (!sourceLoginId) return { ok: false, code: 'ACCOUNT_CHANGED' } as const;
  const { userId, baseUrl } = session;
  const iconPng = await import('./separateAppAvatar')
    .then(({ separateAppAvatar }) => separateAppAvatar(session))
    .catch(() => undefined);
  return profiles.openAccount({
    userId,
    baseUrl,
    sourceLoginId,
    name: name.trim().slice(0, 80) || userId.slice(0, 80),
    iconPng,
  });
}

export function DesktopAccountMenu({
  bridge,
  profiles,
  onError,
  activeSession,
  ...props
}: DesktopProps &
  ComponentProps<typeof AccountMenu> & { onError: () => void; activeSession?: StoredSession }) {
  const { t } = useTranslation();
  const { list } = useDesktopProfiles(bridge, profiles);
  const open = (action: () => ReturnType<DesktopProfilesBridge['open']>) => {
    props.onClose();
    void action().then((result) => {
      if (!result.ok) onError();
    }, onError);
  };
  return (
    <AccountMenu
      {...props}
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
                onClick={() => open(() => openSeparateApp(profiles, session, displayName))}
              >
                <Icon src={Icons.External} size="100" aria-hidden />
              </IconButton>
            )}
          </TooltipProvider>
        );
      }}
      elsewhere={list?.profiles.map(({ id, account, name, previewDataUrl }) => {
        if (
          id === profiles.currentId ||
          !account ||
          (activeSession && sameDesktopAccount(activeSession, account)) ||
          props.others.some(({ session }) => sameDesktopAccount(session, account))
        )
          return null;
        return (
          <AccountMenuRow
            key={id}
            name={name}
            userId={account.userId}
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
  const { list, busy, error, run, refresh } = useDesktopProfiles(bridge, profiles);
  return (
    <SheetScrollArea>
      <AccountSwitcher
        {...props}
        separateAction={({ session, displayName }) => (
          <Box direction="Column" gap="200" alignItems="Start">
            <KitButton
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(
                  () => openSeparateApp(profiles, session, displayName ?? session.userId),
                  () => void refresh()
                )
              }
            >
              {t('featureUi.desktopProfiles.openAccount')}
            </KitButton>
            {list?.profiles.some(
              ({ moving }) =>
                moving?.from === profiles.currentId && sameDesktopAccount(moving, session)
            ) && (
              <Text size="T200" priority="300">
                {t('featureUi.desktopProfiles.moving')}
              </Text>
            )}
          </Box>
        )}
        separateApps={
          <Box as="section" direction="Column" gap="200">
            <Text as="h3" size="H5">
              {t('featureUi.desktopProfiles.title')}
            </Text>
            {error && (
              <Text
                size="T200"
                role="alert"
                ref={(node) => node?.scrollIntoView?.({ block: 'nearest' })}
              >
                {t('featureUi.desktopProfiles.error')}
              </Text>
            )}
            {list && (
              <SeparateAppsList
                list={list.profiles}
                currentId={profiles.currentId}
                busy={busy}
                onOpen={(id) => void run(() => profiles.open(id))}
                onEdit={(row, opener) => openDesktopProfiles(opener, row.id)}
              />
            )}
          </Box>
        }
      />
    </SheetScrollArea>
  );
}
