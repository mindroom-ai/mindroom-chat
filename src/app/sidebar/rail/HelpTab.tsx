import { useAtom, useAtomValue } from 'jotai';
import { helpMenuOpenAtom } from '../../navigation/tourState';
import { useOpenDestination } from '../../navigation/destinationContext';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import {
  Suspense,
  useCallback,
  useLayoutEffect,
  useState,
  type MouseEvent,
  type RefCallback,
} from 'react';
import { IconHelpCircle } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { lazyPart } from '../../lib/lazyPart';
import { useContextualTip } from '../../tour/useContextualTip';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../ui/sidebar/SidebarItem';
import * as css from './HelpTab.css';
import { useRailVisibilityMenuTrigger } from './railVisibilityMenuContext';

const HelpMenu = lazyPart(() =>
  import('../../tour/HelpMenu').then((module) => ({ default: module.HelpMenu }))
);

type HelpTabProps = {
  /** In a phone's top bar rather than the icon rail: opens the menu below the button. */
  inTopBar?: boolean;
  /** Applied to the top-bar button so it matches the bar's touch target. */
  className?: string;
};

/**
 * The `?` Help & guides trigger for the icon rail and phone top bar.
 * Shows an accent dot when a contextual tip applies and opens the popover on click.
 */
export function HelpTab({ inTopBar = false, className }: HelpTabProps) {
  const { t } = useTranslation();
  const { tip } = useContextualTip();
  const [open, setOpen] = useAtom(helpMenuOpenAtom);
  const [button, setButton] = useState<HTMLElement | null>(null);
  const openDestination = useOpenDestination();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const drawerOpen = useAtomValue(phoneNavDrawerOpenAtom);
  const isDefault = phone === inTopBar;
  const canAnchor = isDefault || (phone && drawerOpen);
  const menuButton = canAnchor && (open === button || (open === true && isDefault)) ? button : null;
  const closeMenu = useCallback(() => setOpen(false), [setOpen]);
  const closeAtButton = useCallback(() => {
    setOpen((current) => {
      if (current === button || (current === true && isDefault)) return false;
      return current;
    });
  }, [button, isDefault, setOpen]);
  useLayoutEffect(() => {
    if (canAnchor && button) return closeAtButton;
    return undefined;
  }, [button, canAnchor, closeAtButton]);
  const railMenuProps = useRailVisibilityMenuTrigger('help', {
    disabled: inTopBar,
    onBeforeOpen: closeMenu,
  });
  const toggleMenu = (event: MouseEvent<HTMLElement>) => {
    if (!canAnchor) return;
    if (menuButton) {
      closeAtButton();
      return;
    }
    const anchor = event.currentTarget;
    openDestination({ destination: 'menu/help' });
    // Only replace the default anchor if the dispatcher accepted the open.
    setOpen((current) => (current === true ? anchor : current));
  };

  const hasDot = tip !== undefined && !menuButton;
  const label = tip ? t('tour.help.buttonWithTip') : t('tour.help.button');
  const helpMenu = menuButton && (
    <Suspense fallback={null}>
      <HelpMenu anchor={menuButton} below={inTopBar} onClose={closeAtButton} />
    </Suspense>
  );

  if (inTopBar) {
    return (
      <span className={css.TopBarFrame}>
        <IconButton
          ref={setButton}
          className={className}
          size="400"
          radii="400"
          variant="Background"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={!!menuButton}
          onClick={toggleMenu}
        >
          <IconHelpCircle size={20} stroke={1.8} aria-hidden="true" />
        </IconButton>
        {hasDot && <span className={css.TopBarDot} data-help-tip-dot="true" aria-hidden="true" />}
        {helpMenu}
      </span>
    );
  }

  const renderButton = (tooltipAnchor: RefCallback<HTMLElement>) => (
    <SidebarAvatar
      ref={(element) => {
        // The composed ref can briefly detach on rerenders; only a new node changes the anchor.
        if (element && element !== button) setButton(element);
        tooltipAnchor(element);
      }}
      as="button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={!!menuButton}
      outlined
      onClick={toggleMenu}
      {...railMenuProps}
      data-menu-open={menuButton || railMenuProps?.['data-menu-open'] ? 'true' : undefined}
    >
      <IconHelpCircle size={20} stroke={menuButton ? 2.2 : 1.8} aria-hidden="true" />
    </SidebarAvatar>
  );

  return (
    <SidebarItem>
      <SidebarItemTooltip tooltip={label}>{renderButton}</SidebarItemTooltip>
      {hasDot && (
        <SidebarItemBadge>
          <span className={css.TipDot} data-help-tip-dot="true" aria-hidden="true" />
        </SidebarItemBadge>
      )}
      {helpMenu}
    </SidebarItem>
  );
}
