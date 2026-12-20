import { useWorkspaceThemeProps } from '../theme/useTheme';
import {
  type ComponentPropsWithoutRef,
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useLayoutEffect,
  useState,
} from 'react';
import { IconArrowLeft, IconArrowRight, IconLayoutSidebar } from '@tabler/icons-react';
import { Tooltip } from 'folds';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { CommandPaletteSearchField } from '../command-palette/CommandPaletteSearchField';
import { hasCustomTitlebar } from '../lib/nativeShell';
import type { NavWindow } from '../navigation/desktopHistorySwipe';
import { usePluginPage } from '../plugins/PluginPageRoute';
import { ShortcutLabel, shortcutAttributes } from '../shortcuts/ShortcutKeys';
import type { ShortcutId } from '../shortcuts/shortcuts';
import { useDesktopPageNav } from '../sidebar/desktopPageNavState';
import { InRoomEventRouteContext, type InRoomEventRoute } from '../timeline/inRoomEventRoute';
import { TooltipProvider } from '../ui/directional';
import { TitlebarRecentlyOpened } from './TitlebarRecentlyOpened';
import * as css from './DesktopTitlebarControls.css';

const readHistoryAvailability = () => {
  const nav = (window as NavWindow).navigation;
  if (nav) return { canGoBack: nav.canGoBack, canGoForward: nav.canGoForward };
  const idx: unknown = window.history.state?.idx;
  return { canGoBack: typeof idx === 'number' && idx > 0, canGoForward: false };
};

type HistoryAvailability = ReturnType<typeof readHistoryAvailability>;

function syncHistoryAvailability(setAvailability: Dispatch<SetStateAction<HistoryAvailability>>) {
  const next = readHistoryAvailability();
  setAvailability((current) =>
    current.canGoBack === next.canGoBack && current.canGoForward === next.canGoForward
      ? current
      : next
  );
}

function useHistoryAvailability() {
  const { key } = useLocation();
  const [availability, setAvailability] = useState(readHistoryAvailability);
  useLayoutEffect(() => {
    const nav = (window as NavWindow).navigation;
    const update = () => syncHistoryAvailability(setAvailability);
    nav?.addEventListener?.('currententrychange', update);
    window.addEventListener('popstate', update);
    return () => {
      nav?.removeEventListener?.('currententrychange', update);
      window.removeEventListener('popstate', update);
    };
  }, []);
  // Also catch router pushes and replacements without a Navigation API event.
  useLayoutEffect(() => syncHistoryAvailability(setAvailability), [key]);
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
        // eslint-disable-next-line mindroom/no-raw-button -- Titlebar controls keep their drag exclusion and shortcut hit area.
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

function MacTitlebarControls({ children }: PropsWithChildren) {
  const workspace = useWorkspaceThemeProps(css.Controls);
  const { t } = useTranslation();
  const { canCollapse, collapsed, setCollapsed } = useDesktopPageNav();
  const fillsWindow = Boolean(usePluginPage()?.page.fillsWindow);
  const { canGoBack, canGoForward } = useHistoryAvailability();
  const [inRoomEventRoute, setInRoomEventRoute] = useState<InRoomEventRoute>();

  return (
    <>
      <div {...workspace} data-titlebar-controls="">
        {canCollapse && !fillsWindow && (
          <TitlebarButton
            label={
              collapsed
                ? t('sharedUi.mindroomNavigation.expandNavigationPanel')
                : t('sharedUi.mindroomNavigation.collapseNavigationPanel')
            }
            data-titlebar-sidebar=""
            aria-expanded={!collapsed}
            shortcut="roomList"
            onClick={() => setCollapsed(!collapsed)}
          >
            <IconLayoutSidebar size={19} stroke={1.75} aria-hidden="true" data-directional="" />
          </TitlebarButton>
        )}
        <div className={css.Center}>
          <div className={css.Steps}>
            <TitlebarButton
              label={t('mindroomUi.titlebar.back')}
              disabled={!canGoBack}
              onClick={() => window.history.back()}
            >
              <IconArrowLeft size={19} stroke={1.85} aria-hidden="true" data-directional="" />
            </TitlebarButton>
            <TitlebarButton
              label={t('mindroomUi.titlebar.forward')}
              disabled={!canGoForward}
              onClick={() => window.history.forward()}
            >
              <IconArrowRight size={19} stroke={1.85} aria-hidden="true" data-directional="" />
            </TitlebarButton>
            <TitlebarRecentlyOpened inRoomEventRoute={inRoomEventRoute} />
          </div>
          <CommandPaletteSearchField className={css.Launcher} />
        </div>
      </div>
      <InRoomEventRouteContext value={setInRoomEventRoute}>{children}</InRoomEventRouteContext>
    </>
  );
}

/** The interactive part of the signed-in macOS Electron main window's title bar. */
export function DesktopTitlebarControls({ children }: PropsWithChildren) {
  return hasCustomTitlebar() ? <MacTitlebarControls>{children}</MacTitlebarControls> : children;
}
