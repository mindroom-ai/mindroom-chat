import { Avatar, Box, Icon, Icons, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../../ui/kit/Button';
import type { StoredSession } from '../../matrix/session/sessions';
import { UserAvatar } from '../../avatars/UserAvatar';
import { nameInitials } from '../../lib/common';
import { desktopBridge } from '../../lib/nativeShell';
import { desktopAccountApp } from '../../lib/desktopBridge';
import { openDesktopProfiles } from '../../desktop-profiles/desktopProfilesModal';
import { useDesktopProfiles } from '../../desktop-profiles/useDesktopProfiles';

type AccountSwitcherAccount = {
  session: StoredSession;
  active: boolean;
  displayName?: string;
  avatarUrl?: string;
};

type AccountSwitcherProps = {
  accounts: AccountSwitcherAccount[];
  /** Why the last switch failed. */
  error?: string;
  onOpenSettings: () => void;
  onSwitchAccount: (session: StoredSession) => void;
  onRemoveAccount: (session: StoredSession) => void;
  onAddAccount?: () => void;
  onClose: () => void;
};

function AccountRow({
  account,
  accountNote,
  onOpenSettings,
  onSwitchAccount,
  onRemoveAccount,
}: {
  account: AccountSwitcherAccount;
  accountNote?: string;
  onOpenSettings: () => void;
  onSwitchAccount: (session: StoredSession) => void;
  onRemoveAccount: (session: StoredSession) => void;
}) {
  const { t } = useTranslation();
  const { session, active, displayName, avatarUrl } = account;
  const name = displayName ?? session.userId;

  return (
    <Box
      direction="Column"
      gap="200"
      style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
    >
      <Box gap="300" alignItems="Center">
        <Avatar size="300" radii="Pill">
          <UserAvatar
            userId={session.userId}
            alt={name}
            src={avatarUrl}
            renderFallback={() => <Text size="H6">{nameInitials(name)}</Text>}
          />
        </Avatar>
        <Box direction="Column" grow="Yes" style={{ minWidth: 0 }}>
          <Text size="T300" truncate>
            {name}
          </Text>
          <Text size="T200" priority="300" truncate>
            {session.userId}
          </Text>
        </Box>
        {active && <Icon size="100" src={Icons.Check} aria-label={t('accountSwitcher.active')} />}
      </Box>
      <Box gap="200" wrap="Wrap">
        {active ? (
          <KitButton onClick={onOpenSettings}>
            <Text as="span" size="B300">
              {t('accountSwitcher.openSettings')}
            </Text>
          </KitButton>
        ) : (
          <>
            <KitButton tone="primary" fill="Soft" onClick={() => onSwitchAccount(session)}>
              <Text as="span" size="B300">
                {t('accountSwitcher.switch')}
              </Text>
            </KitButton>
            <KitButton tone="critical" fill="None" onClick={() => onRemoveAccount(session)}>
              <Text as="span" size="B300">
                {t('accountSwitcher.removeFromDevice')}
              </Text>
            </KitButton>
          </>
        )}
      </Box>
      {accountNote && (
        <Text size="T200" priority="300">
          {accountNote}
        </Text>
      )}
    </Box>
  );
}

/** The accounts signed in on this device: switch, remove, or add one. */
export function AccountSwitcher({
  accounts,
  error,
  onOpenSettings,
  onSwitchAccount,
  onRemoveAccount,
  onAddAccount,
  onClose,
}: AccountSwitcherProps) {
  const { t } = useTranslation();
  const { profiles, list } = useDesktopProfiles(desktopBridge());
  return (
    <Box direction="Column" gap="200" style={{ padding: config.space.S400 }}>
      {/* The heading names the dialog. */}
      <Text as="h2" size="H4" style={{ margin: 0 }}>
        {t('accountSwitcher.title')}
      </Text>
      <Text size="T300" priority="300">
        {t('accountSwitcher.description')}
      </Text>
      {error && (
        <Text size="T200" role="alert">
          {error}
        </Text>
      )}
      {accounts.map((account) => (
        <AccountRow
          key={account.session.sessionId}
          account={account}
          accountNote={
            profiles && desktopAccountApp(list?.profiles, profiles.currentId, account.session)
              ? t('featureUi.desktopProfiles.accountCopy')
              : undefined
          }
          onOpenSettings={onOpenSettings}
          onSwitchAccount={onSwitchAccount}
          onRemoveAccount={onRemoveAccount}
        />
      ))}
      <Box gap="200" wrap={profiles ? 'Wrap' : undefined} justifyContent="End">
        {profiles && (
          <KitButton onClick={({ currentTarget }) => openDesktopProfiles(currentTarget)}>
            {t('featureUi.desktopProfiles.manage')}
          </KitButton>
        )}
        {onAddAccount && (
          <KitButton tone="primary" onClick={onAddAccount}>
            <Text as="span" size="B300">
              {t('accountSwitcher.addAccount')}
            </Text>
          </KitButton>
        )}
        <KitButton onClick={onClose}>
          <Text as="span" size="B300">
            {t('accountSwitcher.close')}
          </Text>
        </KitButton>
      </Box>
    </Box>
  );
}
