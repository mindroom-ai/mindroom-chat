import { useId, type ComponentProps, type FocusEvent } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Avatar, Box, Icon, Icons, Text, Tooltip, type IconSrc } from 'folds';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { PopOut, TooltipProvider, ownDirectionBlock, ownDirectionLine } from '../../ui/directional';
import { IconButton, Line, Menu, MenuItem } from '../../ui/glass/GlassPrimitives';
import { useMenuBehaviour } from '../../ui/glass/menuBehaviour';
import { useViewportMenuPlacement } from '../../ui/useViewportMenuPlacement';
import { MenuEntry } from '../../ui/MenuEntry';
import { UserAvatar } from '../../avatars/UserAvatar';
import type { StoredSession } from '../../matrix/session/sessions';
import { nameInitials } from '../../lib/common';
import { stopPropagation } from '../../lib/keyboard';
import { formatEndTime } from '../../lib/time';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { personalStatusAtom, type PersonalStatusControl } from '../status/personalStatusState';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { useDesktopProfiles } from '../../desktop-profiles/useDesktopProfiles';
import {
  desktopAccountApp,
  sameDesktopAccount,
  type DesktopAccountIdentity,
  type DesktopProfilesBridge,
} from '../../lib/desktopBridge';
import { desktopBridge } from '../../lib/nativeShell';
import { getMxIdServer } from '../../lib/matrixIds';
import * as css from './AccountMenu.css';

/** An account signed in on this device, as the menu lists it. */
export type AccountMenuAccount = {
  session: StoredSession;
  displayName: string;
  avatarUrl?: string;
};

type AccountMenuProps = {
  /** The rail button the menu opens from; pressing it again closes the menu. */
  anchor: HTMLElement;
  /** The signed-in account, shown in the header. */
  active: { userId: string; displayName: string; avatarUrl?: string };
  /** The device's other accounts; choosing one switches to it. */
  others: AccountMenuAccount[];
  onOpenSettings: () => void;
  onSwitchAccount: (session: StoredSession) => void;
  onAddAccount: () => void;
  /** Signs out the active account, after the app's shared logout confirmation. */
  onSignOut: () => void;
  /** Opens the accounts dialog, which can also remove an account. */
  onManageAccounts?: () => void;
  sessions?: StoredSession[];
  onDesktopError?: () => void;
  onClose: () => void;
  /** Where the menu opens: beside the rail (default) or below a phone's top bar. */
  below?: boolean;
};

function AccountAvatar({
  userId,
  name,
  src,
  large = false,
}: {
  userId: string;
  name: string;
  src?: string;
  large?: boolean;
}) {
  // Decoration: the name beside it, or the row's label, already says whose picture it is, and a
  // menu may hold nothing but its items, so the picture stays out of the accessibility tree.
  return (
    <Avatar radii="Pill" aria-hidden="true" className={large ? css.HeaderAvatar : css.Avatar}>
      <UserAvatar
        userId={userId}
        src={src}
        alt={name}
        renderFallback={() => <Text size={large ? 'H4' : 'L400'}>{nameInitials(name)}</Text>}
      />
    </Avatar>
  );
}

export function separateAppServer(
  { userId, baseUrl }: DesktopAccountIdentity,
  homeservers: readonly string[] = []
) {
  const normalize = (name: string) => name.replace(/\/+$/, '').toLowerCase();
  const domain = getMxIdServer(userId)?.toLowerCase();
  const host = baseUrl.match(/^https?:\/\/([^/]+)/i)?.[1]?.toLowerCase();
  return (
    homeservers.find((name) => normalize(name) === domain) ??
    homeservers.find((name) => normalize(name) === normalize(baseUrl)) ??
    homeservers.find((name) => normalize(name) === host) ??
    baseUrl
  );
}

const ManageIcon: IconSrc = () => (
  <g stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <circle cx="9" cy="8.5" r="3.5" />
    <path d="M2.8 19.5c.5-3.5 3-5.5 6.2-5.5s5.7 2 6.2 5.5M15.5 5.3a3.5 3.5 0 0 1 0 6.4M18 14.6a6.2 6.2 0 0 1 3.2 4.9" />
  </g>
);

const LogOutIcon: IconSrc = () => (
  <path
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    d="M14 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H14M10.5 12H20M16.5 8.5 20 12l-3.5 3.5"
  />
);

function RowIcon({ src, directional }: { src: IconSrc; directional?: boolean }) {
  return (
    <Icon
      size="100"
      src={src}
      className={css.LeadingIcon}
      aria-hidden
      data-directional={directional || undefined}
    />
  );
}

function StatusRow({
  status,
  onOpen,
}: {
  status: PersonalStatusControl['status'];
  onOpen: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  return (
    <MenuItem
      role="menuitem"
      size="400"
      radii="300"
      variant="SurfaceVariant"
      fill="Soft"
      className={css.StatusRow}
      before={<RowIcon src={Icons.Clock} />}
      after={
        status && <Icon size="50" src={Icons.Pencil} className={css.TrailingIcon} aria-hidden />
      }
      onClick={onOpen}
    >
      <Box as="span" direction="Column" className={css.TextColumn}>
        <Text as="span" size="B400" priority={status ? undefined : '300'} {...ownDirectionBlock}>
          {status?.text ?? t('featureUi.personalStatus.set')}
        </Text>
        {status && (
          <>
            {' '}
            <Text as="span" size="T200" priority="300">
              {t('featureUi.personalStatus.ends', {
                time: formatEndTime(Date.parse(status.expires_at), hour24Clock, i18n.language),
              })}
            </Text>
          </>
        )}
      </Box>
    </MenuItem>
  );
}

function AccountMenuRow({
  name,
  userId,
  ...item
}: ComponentProps<typeof MenuItem> & { name: string; userId?: string }) {
  return (
    <MenuItem
      role="menuitem"
      size="400"
      radii="300"
      variant="Surface"
      className={css.Row}
      {...item}
    >
      <Box as="span" direction="Column" className={css.TextColumn}>
        <Text as="span" size="B400" truncate {...ownDirectionLine}>
          {name}
        </Text>
        {userId && (
          <Text as="span" size="T200" priority="300" {...ownDirectionLine}>
            {userId}
          </Text>
        )}
      </Box>
    </MenuItem>
  );
}

/** Account switching and actions in one scrolling menu beside the rail or phone account button. */
export function AccountMenu({
  anchor,
  active,
  others,
  onOpenSettings,
  onSwitchAccount,
  onAddAccount,
  onSignOut,
  onManageAccounts,
  sessions = [],
  onDesktopError,
  onClose,
  below = false,
}: AccountMenuProps) {
  const { t } = useTranslation();
  const homeserverList = useOptionalClientConfig()?.homeserverList;
  const { profiles, list } = useDesktopProfiles(desktopBridge());
  const open = (action: () => ReturnType<DesktopProfilesBridge['open']>) => {
    onClose();
    void action().then(
      (result) => {
        if (!result.ok) onDesktopError?.();
      },
      () => onDesktopError?.()
    );
  };
  const separateAction = ({ session, displayName }: AccountMenuAccount) => {
    if (!profiles) return null;
    const create = async () =>
      profiles.openAccount({
        userId: session.userId,
        baseUrl: session.baseUrl,
        server: separateAppServer(session, homeserverList),
        name: displayName.trim().slice(0, 80) || session.userId.slice(0, 80),
        iconPng: await import('./separateAppAvatar')
          .then(({ separateAppAvatar }) => separateAppAvatar(session))
          .catch(() => undefined),
      });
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
            onClick={() => open(create)}
          >
            <Icon src={Icons.External} size="100" aria-hidden />
          </IconButton>
        )}
      </TooltipProvider>
    );
  };
  const personalStatus = useAtomValue(personalStatusAtom);
  const nameId = useId();
  const userIdId = useId();
  const entries = useMenuBehaviour<HTMLDivElement>('menu', undefined, undefined);
  const { anchorRect, maxBlockSize } = useViewportMenuPlacement(anchor, below);
  // The app's focus manager focuses the first item without scrolling, so a short menu would hide
  // the focused item, and its focus ring, below the fold of the scrolling body.
  const showFocusedItem = (event: FocusEvent<HTMLElement>) =>
    event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const onAnchor = (target: EventTarget | null) =>
    target instanceof Node && anchor.contains(target);
  const closeThen = (action: () => void) => () => {
    onClose();
    action();
  };

  const menu = (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        returnFocusOnDeactivate: false,
        onDeactivate: onClose,
        escapeDeactivates: stopPropagation,
        // The button toggles the menu itself, so its press passes through instead of closing.
        clickOutsideDeactivates: (event) => !onAnchor(event.target),
        allowOutsideClick: (event) => onAnchor(event.target),
      }}
    >
      <Menu role="none" className={css.MenuSurface} style={{ maxBlockSize }}>
        <div
          role="menu"
          tabIndex={-1}
          aria-labelledby={`${nameId} ${userIdId}`}
          ref={entries.ref}
          onKeyDown={entries.onKeyDown}
          className={css.MenuBody}
          onFocus={showFocusedItem}
        >
          <div className={css.Identity}>
            <AccountAvatar
              userId={active.userId}
              name={active.displayName}
              src={active.avatarUrl}
              large
            />
            <Box direction="Column" className={css.TextColumn}>
              <Text id={nameId} size="H5" truncate className={css.HeaderName} {...ownDirectionLine}>
                {active.displayName}
              </Text>
              <Text id={userIdId} size="T200" priority="300" truncate {...ownDirectionLine}>
                {active.userId}
              </Text>
            </Box>
          </div>
          {personalStatus && (
            <StatusRow
              status={personalStatus.status}
              onOpen={closeThen(() => personalStatus.edit(anchor))}
            />
          )}
          <Line variant="Surface" size="300" role="separator" className={css.Divider} />
          {others.map((account) => {
            const external =
              profiles && desktopAccountApp(list?.profiles, profiles.currentId, account.session);
            const item = (
              <AccountMenuRow
                key={account.session.sessionId}
                name={account.displayName}
                userId={account.session.userId}
                style={profiles ? { flex: 1, minInlineSize: 0 } : undefined}
                aria-label={t('accountsRail.switchAria', {
                  name: account.displayName,
                  userId: account.session.userId,
                })}
                before={
                  <AccountAvatar
                    userId={account.session.userId}
                    name={account.displayName}
                    src={account.avatarUrl}
                  />
                }
                after={
                  <Icon
                    size="50"
                    className={css.TrailingIcon}
                    src={external ? Icons.External : Icons.ChevronRight}
                    data-directional={external ? undefined : true}
                    aria-hidden
                  />
                }
                onClick={closeThen(() => onSwitchAccount(account.session))}
              />
            );
            return profiles ? (
              <Box key={account.session.sessionId} alignItems="Center" role="none">
                {item}
                {!external && separateAction(account)}
              </Box>
            ) : (
              item
            );
          })}
          {profiles &&
            list?.profiles.map(({ id, account, openedFor, name, previewDataUrl }) => {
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
          <MenuEntry
            role="menuitem"
            className={css.Row}
            label={t('accountsRail.addAccount')}
            before={<RowIcon src={Icons.Plus} />}
            onSelect={closeThen(onAddAccount)}
          />
          {onManageAccounts && (
            <MenuEntry
              role="menuitem"
              className={css.Row}
              label={t('accountsRail.manageAccounts')}
              before={<RowIcon src={ManageIcon} />}
              onSelect={closeThen(onManageAccounts)}
            />
          )}
          <Line variant="Surface" size="300" role="separator" className={css.Divider} />
          <MenuEntry
            role="menuitem"
            className={css.Row}
            label={t('settings.title')}
            before={<RowIcon src={Icons.Setting} />}
            shortcut="settings"
            onSelect={closeThen(onOpenSettings)}
          />
          <MenuEntry
            role="menuitem"
            className={css.SignOutRow}
            label={t('featureUi.accountMenu.logOut')}
            before={<RowIcon src={LogOutIcon} directional />}
            critical
            onSelect={closeThen(onSignOut)}
          />
        </div>
      </Menu>
    </FocusTrap>
  );

  return (
    <PopOut
      anchor={anchorRect}
      position={below ? 'Bottom' : 'Right'}
      align="End"
      offset={8}
      content={menu}
    />
  );
}
