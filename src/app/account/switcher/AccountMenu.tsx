import { useId, type FocusEvent } from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { PopOut, ownDirectionLine } from '../../ui/directional';
import { Line, Menu, MenuItem } from '../../ui/glass/GlassPrimitives';
import { useMenuBehaviour } from '../../ui/glass/menuBehaviour';
import { useViewportMenuPlacement } from '../../ui/useViewportMenuPlacement';
import { ShortcutHint, shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { UserAvatar } from '../../avatars/UserAvatar';
import type { StoredSession } from '../../matrix/session/sessions';
import { nameInitials } from '../../lib/common';
import { stopPropagation } from '../../lib/keyboard';
import { useAtomValue } from 'jotai';
import { formatEndTime } from '../../lib/time';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { personalStatusAtom } from '../status/personalStatusState';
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
  /** The signed-in account, named in the centered card at the top. */
  active: { userId: string; displayName: string; avatarUrl?: string };
  /** The device's other accounts; choosing one switches to it. */
  others: AccountMenuAccount[];
  onOpenSettings: () => void;
  onSwitchAccount: (session: StoredSession) => void;
  onAddAccount: () => void;
  /** Signs out the active account, after the app's shared logout confirmation. */
  onSignOut: () => void;
  /** Opens the accounts dialog, which can also remove an account; absent with one account. */
  onManageAccounts?: () => void;
  onOpenProfiles?: () => void;
  onClose: () => void;
  /** Where the menu opens: beside the rail (default) or below a phone's top bar. */
  below?: boolean;
};

function AccountAvatar({
  userId,
  name,
  src,
  size,
}: {
  userId: string;
  name: string;
  src?: string;
  size: '300' | '500';
}) {
  // Decoration: the name beside it, or the row's label, already says whose picture it is, and a
  // menu may hold nothing but its items, so the picture stays out of the accessibility tree.
  return (
    <Avatar size={size} radii="Pill" aria-hidden="true">
      <UserAvatar
        userId={userId}
        src={src}
        alt={name}
        renderFallback={() => (
          <Text size={size === '500' ? 'H4' : 'L400'}>{nameInitials(name)}</Text>
        )}
      />
    </Avatar>
  );
}

/** What the person is up to and until when, or the offer to say so; it opens the status dialog. */
function StatusField({ onOpen }: { onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const status = useAtomValue(personalStatusAtom)?.status;
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The status shares the outlined face of the account menu's Settings.
    <button type="button" role="menuitem" className={css.StatusField} onClick={onOpen}>
      <Icon size="100" src={Icons.Clock} className={css.RowArrow} aria-hidden />
      <Box as="span" direction="Column" className={css.TextColumn}>
        <Text
          as="span"
          size="B400"
          priority={status ? undefined : '300'}
          truncate
          title={status?.text}
          {...ownDirectionLine}
        >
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
      {status && <Icon size="50" src={Icons.Pencil} className={css.RowArrow} aria-hidden />}
    </button>
  );
}

/**
 * The menu of the rail's account button: centered account details, the person's status where the
 * server has one, Settings (paired with Profiles when available), other accounts with Manage, and
 * a split Add account / Log out footer. It opens beside the button; arrow keys walk every
 * actionable item in visual order, and Escape or a press elsewhere closes it. Like the app's
 * other menus it leaves keyboard focus to `installOverlayFocus`: opened with Enter or Space it
 * focuses the first item, and a key that closes it gives focus back to the button. On a short window
 * the header and the accounts scroll above the footer, and the menu follows window resizes.
 */
export function AccountMenu({
  anchor,
  active,
  others,
  onOpenSettings,
  onSwitchAccount,
  onAddAccount,
  onSignOut,
  onManageAccounts,
  onOpenProfiles,
  onClose,
  below = false,
}: AccountMenuProps) {
  const { t } = useTranslation();
  const personalStatus = useAtomValue(personalStatusAtom);
  const nameId = useId();
  const userIdId = useId();
  const othersHeadingId = useId();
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
        >
          <div className={css.MenuScrollBody} onFocus={showFocusedItem}>
            <div className={css.Identity}>
              <AccountAvatar
                userId={active.userId}
                name={active.displayName}
                src={active.avatarUrl}
                size="500"
              />
              <Text id={nameId} size="H5" truncate className={css.HeaderName} {...ownDirectionLine}>
                {active.displayName}
              </Text>
              <Text
                id={userIdId}
                size="T200"
                priority="300"
                truncate
                className={css.HeaderUserId}
                {...ownDirectionLine}
              >
                {active.userId}
              </Text>
            </div>
            {personalStatus && (
              <StatusField onOpen={closeThen(() => personalStatus.edit(anchor))} />
            )}
            <div className={classNames(css.Actions, onOpenProfiles && css.PairedActions)}>
              {/* eslint-disable-next-line mindroom/no-raw-button -- Settings wraps its shortcut with the label in the paired account grid. */}
              <button
                type="button"
                role="menuitem"
                className={css.ActionButton}
                {...shortcutAttributes('settings')}
                onClick={closeThen(onOpenSettings)}
              >
                <Icon size="100" src={Icons.Setting} className={css.ActionIcon} aria-hidden />
                <span className={css.ControlLabel}>{t('settings.title')}</span>
                <ShortcutHint id="settings" />
              </button>
              {onOpenProfiles && (
                // eslint-disable-next-line mindroom/no-raw-button -- Profiles shares the wrapping account grid and its equal-width Settings slot.
                <button
                  type="button"
                  role="menuitem"
                  className={css.ActionButton}
                  onClick={closeThen(onOpenProfiles)}
                >
                  <Icon
                    size="100"
                    className={css.ActionIcon}
                    aria-hidden
                    src={() => (
                      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                        <rect x="3" y="3.5" width="13.5" height="12" rx="2" />
                        <path d="M3 7.5h13.5M7.5 19a2 2 0 0 0 2 2H19a2 2 0 0 0 2-2v-9a2 2 0 0 0-1.5-2" />
                      </g>
                    )}
                  />
                  <span className={css.ControlLabel}>{t('featureUi.desktopProfiles.title')}</span>
                </button>
              )}
            </div>
            {others.length > 0 && (
              <div role="group" aria-labelledby={othersHeadingId} className={css.Accounts}>
                <div className={css.AccountsHead}>
                  <Text as="span" id={othersHeadingId} size="T200" priority="300">
                    {t('featureUi.accountMenu.otherAccounts')}
                  </Text>
                  {onManageAccounts && (
                    <MenuItem
                      role="menuitem"
                      size="300"
                      radii="300"
                      variant="Surface"
                      className={css.ManageButton}
                      // Named by its visible label, as voice control needs; the heading tells
                      // a screen reader what it manages.
                      aria-describedby={othersHeadingId}
                      onClick={closeThen(onManageAccounts)}
                    >
                      <Text as="span" size="T200">
                        {t('featureUi.accountMenu.manage')}
                      </Text>
                    </MenuItem>
                  )}
                </div>
                {others.map((account) => (
                  <MenuItem
                    key={account.session.sessionId}
                    role="menuitem"
                    size="400"
                    radii="300"
                    variant="SurfaceVariant"
                    className={css.AccountRow}
                    aria-label={t('accountsRail.switchAria', {
                      name: account.displayName,
                      userId: account.session.userId,
                    })}
                    before={
                      <AccountAvatar
                        userId={account.session.userId}
                        name={account.displayName}
                        src={account.avatarUrl}
                        size="300"
                      />
                    }
                    after={
                      <Icon
                        size="50"
                        className={css.RowArrow}
                        src={Icons.ChevronRight}
                        data-directional
                        aria-hidden
                      />
                    }
                    onClick={closeThen(() => onSwitchAccount(account.session))}
                  >
                    <Box as="span" direction="Column" className={css.TextColumn}>
                      <Text as="span" size="B400" truncate {...ownDirectionLine}>
                        {account.displayName}
                      </Text>
                      <Text
                        as="span"
                        size="T200"
                        priority="300"
                        className={css.AccountId}
                        {...ownDirectionLine}
                      >
                        {account.session.userId}
                      </Text>
                    </Box>
                  </MenuItem>
                ))}
              </div>
            )}
          </div>
          <Line variant="Surface" size="300" role="separator" className={css.Divider} />
          <div className={css.SplitFooter}>
            {/* eslint-disable-next-line mindroom/no-raw-button -- Add account owns one half of the split footer and its keyboard order. */}
            <button
              type="button"
              role="menuitem"
              className={css.SplitFooterButton}
              onClick={closeThen(onAddAccount)}
            >
              <Icon size="100" src={Icons.Plus} className={css.IconShrink} aria-hidden />
              <span className={css.ControlLabel}>{t('accountsRail.addAccount')}</span>
            </button>
            {/* eslint-disable-next-line mindroom/no-raw-button -- Log out owns the critical half of the split footer and its separator. */}
            <button
              type="button"
              role="menuitem"
              className={classNames(css.SplitFooterButton, css.SplitFooterSignOut)}
              onClick={closeThen(onSignOut)}
            >
              <Icon size="100" src={Icons.Power} className={css.IconShrink} aria-hidden />
              <span className={css.ControlLabel}>{t('featureUi.accountMenu.logOut')}</span>
            </button>
          </div>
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
