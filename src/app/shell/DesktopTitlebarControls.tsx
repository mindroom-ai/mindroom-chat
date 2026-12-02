import { type ComponentPropsWithoutRef, useLayoutEffect, useState } from 'react';
import { IconArrowLeft, IconArrowRight, IconLayoutSidebar } from '@tabler/icons-react';
import { Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { hasCustomTitlebar } from '../lib/nativeShell';
import type { NavWindow } from '../navigation/desktopHistorySwipe';
import { ShortcutLabel, shortcutAttributes } from '../shortcuts/ShortcutKeys';
import type { ShortcutId } from '../shortcuts/shortcuts';
import { useDesktopPageNav } from '../sidebar/desktopPageNavState';
import { TooltipProvider } from '../ui/directional';
import * as css from './DesktopTitlebarControls.css';

const readHistoryAvailability = () => {
  const nav = (window as NavWindow).navigation;
  if (nav) return { canGoBack: nav.canGoBack, canGoForward: nav.canGoForward };
  const idx: unknown = window.history.state?.idx;
  return { canGoBack: typeof idx === 'number' && idx > 0, canGoForward: false };
};

function useHistoryAvailability() {
  const { key } = useLocation();
  const [availability, setAvailability] = useState(readHistoryAvailability);
  useLayoutEffect(() => {
    const nav = (window as NavWindow).navigation;
    const update = () => setAvailability(readHistoryAvailability());
    nav?.addEventListener('currententrychange', update);
    window.addEventListener('popstate', update);
    update();
    return () => {
      nav?.removeEventListener('currententrychange', update);
      window.removeEventListener('popstate', update);
    };
  }, [key]); // Also catch router pushes and replacements without a Navigation API event.
  return availability;
}

function TitlebarButton({
  label,
  shortcut,
  ...props
}: ComponentPropsWithoutRef<'button'> & { label: string; shortcut?: ShortcutId }) {
  return (
    <TooltipProvider
      position="Bottom"
      delay={400}
      tooltip={
        <Tooltip>
          <ShortcutLabel label={label} id={shortcut} />
        </Tooltip>
      }
    >
      {(ref) => (
        <button
          {...props}
          ref={ref}
          type="button"
          className={css.Button}
          aria-label={label}
          {...shortcutAttributes(shortcut)}
        />
      )}
    </TooltipProvider>
  );
}

function MacTitlebarControls() {
  const { t } = useTranslation();
  const { canCollapse, collapsed, setCollapsed } = useDesktopPageNav();
  const { canGoBack, canGoForward } = useHistoryAvailability();
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-titlebar-controls', '');
    return () => root.removeAttribute('data-titlebar-controls');
  }, []);

  return (
    <div className={css.Controls} data-titlebar-controls="">
      {canCollapse && (
        <TitlebarButton
          label={
            collapsed
              ? t('sharedUi.mindroomNavigation.expandNavigationPanel')
              : t('sharedUi.mindroomNavigation.collapseNavigationPanel')
          }
          aria-expanded={!collapsed}
          shortcut="roomList"
          onClick={() => setCollapsed(!collapsed)}
        >
          <IconLayoutSidebar size={17} stroke={1.75} aria-hidden="true" />
        </TitlebarButton>
      )}
      <TitlebarButton
        label={t('mindroomUi.titlebar.back')}
        disabled={!canGoBack}
        onClick={() => window.history.back()}
      >
        <IconArrowLeft size={17} stroke={1.85} aria-hidden="true" />
      </TitlebarButton>
      <TitlebarButton
        label={t('mindroomUi.titlebar.forward')}
        disabled={!canGoForward}
        onClick={() => window.history.forward()}
      >
        <IconArrowRight size={17} stroke={1.85} aria-hidden="true" />
      </TitlebarButton>
    </div>
  );
}

/** The interactive part of the signed-in macOS Electron main window's title bar. */
export function DesktopTitlebarControls() {
  return hasCustomTitlebar() ? <MacTitlebarControls /> : null;
}
