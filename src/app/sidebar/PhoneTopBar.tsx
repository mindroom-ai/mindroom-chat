import { useLocation, useNavigate } from 'react-router-dom';
import { useDestinationReturnActive } from '../routes/historyStack';
import { isConnectionsPath } from '../routes/pathUtils';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { DialogCloseButton } from '../ui/DialogChrome';
import { KitButton } from '../ui/kit/Button';
import { IconButton } from '../ui/glass/GlassPrimitives';
import { useWorkspaceThemeProps } from '../theme/useTheme';
import { useCallback, useId, useState, useSyncExternalStore, type MouseEvent } from 'react';
import classNames from 'classnames';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import {
  PHONE_NAV_MENU_BUTTON_ID,
  phoneLayerOpenAtom,
  phoneNavDrawerOpenAtom,
  phonePageElementAtom,
} from '../navigation/phoneNavDrawer';
import { skipActiveLiveSlide } from '../navigation/phonePageSlide';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import {
  callPanelRoomAtom,
  isActiveCallShownIn,
  useActiveCall,
  useInCall,
  type ActiveCall,
} from '../calls/callStore';
import { useActiveCallShortcut } from '../calls/useActiveCallShortcut';
import { useShortcut } from '../shortcuts/useShortcut';
import { hasCustomTitlebar } from '../lib/nativeShell';
import { CommandPaletteSearchField } from '../command-palette/CommandPaletteSearchField';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToUnreadAtom } from '../matrix/state/roomToUnread';
import { useRoomsUnread } from '../matrix/state/useUnread';
import { useActivityBadge } from '../activity/useActivityRows';
import { ActivitySheet } from '../activity/ActivitySheet';
import { useRailButtons } from '../settings/railButtons';
import { HelpTab } from './rail/HelpTab';
import { SettingsTab } from './rail/SettingsTab';
import { ActivityBadge } from '../activity/ActivityBadge';
import { MenuIcon } from '../ui/sidebar/MenuIcon';
import * as css from '../ui/sidebar/PhoneTopBar.css';

/** The drawer's element, which the menu button controls. */
export const PHONE_NAV_DRAWER_ID = 'phone-nav-drawer';

/** The menu button, with a dot while any room has unread messages. */
function MenuButton() {
  const { t } = useTranslation();
  const [open, setOpen] = useAtom(phoneNavDrawerOpenAtom);
  const unread = useRoomsUnread(useAtomValue(allRoomsAtom), roomToUnreadAtom);
  const unreadId = useId();
  // Any unread room, also one whose messages notify nobody, as the rail's badges count them.
  const hasUnread = !!unread;
  return (
    <div className={css.MenuButtonFrame}>
      <IconButton
        id={PHONE_NAV_MENU_BUTTON_ID}
        className={css.BarControl}
        size="400"
        radii="300"
        variant={open ? 'Secondary' : 'Background'}
        // One name; whether the drawer is out is `aria-expanded`'s to say.
        aria-label={t('featureUi.phoneNav.navigation')}
        aria-expanded={open}
        aria-controls={PHONE_NAV_DRAWER_ID}
        aria-describedby={hasUnread ? unreadId : undefined}
        onClick={() => {
          if (!open) skipActiveLiveSlide();
          setOpen(!open);
        }}
      >
        <Icon src={MenuIcon} />
      </IconButton>
      {hasUnread && (
        <span className={css.UnreadDot} data-highlight={(unread?.highlight ?? 0) > 0 || undefined}>
          <span id={unreadId} hidden>
            {t('thread.aria.unreadMessages')}
          </span>
        </span>
      )}
    </div>
  );
}

/** The Activity bell, with the unread count; it slides the Activity list up as a sheet. */
function ActivityBell() {
  const { t } = useTranslation();
  const { count, needsYou } = useActivityBadge();
  const [open, setOpen] = useState(false);
  const label = count > 0 ? t('activity.bellLabelCount', { count }) : t('activity.bellLabel');
  return (
    <div className={css.BellFrame}>
      <IconButton
        className={css.BarControl}
        size="400"
        radii="400"
        variant="Background"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Icon size="200" src={Icons.Bell} />
      </IconButton>
      {count > 0 && (
        <span className={css.BellBadge} aria-hidden>
          <ActivityBadge count={count} needsYou={needsYou} />
        </span>
      )}
      {open && <ActivitySheet requestClose={() => setOpen(false)} />}
    </div>
  );
}

function ReturnToCallButton({ active }: { active: ActiveCall }) {
  const { t } = useTranslation();
  const { label, icon, microphone, speaking, openHome } = useActiveCallShortcut(active);
  const mutedId = useId();
  // The rail, which has this shortcut on wider screens, is away with the drawer.
  useShortcut(
    'callView',
    () => {
      openHome();
      return true;
    },
    true,
    { priority: -1 }
  );

  return (
    <div className={css.ReturnToCallRow}>
      <KitButton
        tone="success"
        pill
        size="lg"
        fullWidth
        className={css.ReturnToCallButton}
        data-speaking={speaking || undefined}
        aria-describedby={microphone ? undefined : mutedId}
        onClick={(event: MouseEvent<HTMLButtonElement>) => openHome(event.currentTarget)}
      >
        <Icon src={icon} size="100" filled aria-hidden />
        <Text as="span" size="T300" truncate>
          {label}
        </Text>
      </KitButton>
      {!microphone && (
        <span id={mutedId} hidden>
          {t('featureUi.calls.panel.microphoneOff')}
        </span>
      )}
    </div>
  );
}

function PhoneReturnToCall() {
  const active = useActiveCall();
  const inCall = useInCall();
  const currentRoomId = useSelectedRoom();
  const panelRoomId = useAtomValue(callPanelRoomAtom);
  if (!active || !inCall) return null;
  if (
    currentRoomId &&
    currentRoomId === panelRoomId &&
    isActiveCallShownIn(active, currentRoomId)
  ) {
    return null;
  }
  return <ReturnToCallButton active={active} />;
}

/** A rendered Back button owns the return; parked pages and chrome do not. */
function usePageBackOwner(enabled: boolean) {
  const page = useAtomValue(phonePageElementAtom);
  const activePage = enabled ? page : null;
  const subscribe = useCallback(
    (update: () => void) => {
      if (!activePage) return () => undefined;
      const observer = new MutationObserver(update);
      observer.observe(activePage, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-hidden', 'hidden', 'data-page-back-owner'],
      });
      return () => observer.disconnect();
    },
    [activePage]
  );
  const getSnapshot = useCallback(
    () =>
      activePage !== null &&
      Array.from(activePage.querySelectorAll('[data-page-back-owner]')).some((owner) => {
        const hidden = owner.closest('[aria-hidden="true"], [hidden]');
        // An open drawer or sheet hides the active page, not its ownership of Back.
        return !hidden || hidden === activePage;
      }),
    [activePage]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

/**
 * A phone's top bar, above every page: the menu button that slides the navigation drawer in, a
 * search field that opens the command palette (and names its keyboard shortcut), the Activity
 * bell, the account and the way back to a call running out of view.
 */
export function PhoneTopBar() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const returning = useDestinationReturnActive();
  const layerOpen = useAtomValue(phoneLayerOpenAtom);
  const hasOwnBack = usePageBackOwner(returning);
  const showReturn = returning && !layerOpen && !hasOwnBack;
  const workspace = useWorkspaceThemeProps(css.PhoneChrome);
  const shown = useRailButtons();
  const goBack = () => void navigate(-1);
  return (
    <div {...workspace} data-phone-top-bar>
      <div className={css.PhoneTopBar}>
        {!showReturn ? (
          <MenuButton />
        ) : isConnectionsPath(pathname) ? (
          <DialogCloseButton
            id={PHONE_NAV_MENU_BUTTON_ID}
            label={t('mindroomUi.local-mindroom.connect.backToChat')}
            onClick={goBack}
          />
        ) : (
          <PhoneBackButton onBack={goBack} />
        )}
        {hasCustomTitlebar() ? (
          <div className={css.SearchField} aria-hidden />
        ) : (
          <CommandPaletteSearchField className={classNames(css.SearchField, css.BarControl)} />
        )}
        <ActivityBell />
        {shown.help && <HelpTab inTopBar className={css.BarControl} />}
        <SettingsTab inTopBar className={css.BarControl} />
      </div>
      <PhoneReturnToCall />
    </div>
  );
}
