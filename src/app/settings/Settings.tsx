import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { DialogCloseButton } from '../ui/DialogChrome';
import { MenuItem } from '../ui/glass/GlassPrimitives';
import { ModalLayer } from '../ui/ModalLayer';
import { useTranslation } from 'react-i18next';
import { PageNav, PageNavHeader, PageRoot } from '../ui/page/Page';
import { NavCategoryHeader } from '../ui/nav/NavCategoryHeader';
import { LOGOUT_DIALOG_TITLE_ID, LogoutDialog } from '../account/LogoutDialog';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { ArchivedRooms } from '../rooms/archive/ArchivedRoomsPage';
import { LocalMindroom } from '../local-mindroom/LocalMindroom';
import { ServerAccounts } from '../server-admin/ServerAccounts';
import { MindroomSettingsPage } from './pages/AgentSettingsPages';
import {
  getSettingsMenuItems,
  resolveSettingsInitialPage,
  type SettingsMenuItem,
} from './settingsMenu';
import {
  SETTINGS_GROUPS,
  getShownSettings,
  isSettingsPageShown,
  resolveSettingsPageId,
  type SettingsPageId,
} from '../preferences/settingsRegistry';
import { searchSettings, type SettingsSearchResult } from './settingsSearchIndex';
import { SettingsTargetContext, type SettingsTarget } from '../preferences/settingsTarget';
import { revealSetting } from './revealSetting';
import { SettingsSearch } from './SettingsSearch';
import { useSettingsSearchValues } from './useSettingsSearchValues';
import { PhoneSwipeBackStage } from '../navigation/PhoneSwipeBackStage';
import { registerSettingsStepBack } from '../navigation/settingsModal';
import type { SettingsPage } from '../navigation/settingsPages';
import { useClientConfig } from '../config/useClientConfig';
import { isPluginEnabled, usePluginClientConfig } from '../plugins/pluginConfig';
import { usePluginRailTabs } from '../plugins/railTabs';
import { registeredPlugins } from '../plugins/registry';
import { useSettingsContext } from './useSettingsContext';
import { About } from './pages/About';
import { Account } from '../account/settings/Account';
import { Appearance } from './pages/Appearance';
import { Chats } from './pages/Chats';
import { DeveloperTools } from './pages/DeveloperTools';
import { LanguageRegion } from './pages/LanguageRegion';
import { Notifications } from '../notifications/settings/Notifications';
import { PrivacySecurity } from './pages/PrivacySecurity';
import { AppleWatch } from '../account/watch/WatchSettings';
import { Sidebar } from './pages/InterfaceSettings';
import { Plugins } from './pages/Plugins';
import { StorageOffline } from './pages/StorageOffline';
import { SettingsBreadcrumbRoot, SettingsPageFrame } from '../ui/settings/SettingsPageFrame';
import {
  SettingsClose,
  SettingsMenu,
  SettingsMenuFooter,
  SettingsMenuGroup,
  SettingsMenuGroupLabel,
  SettingsMenuHeading,
  SettingsMenuTitle,
  SettingsNav,
  SettingsNavRow,
} from '../ui/settings/frame.css';

type SettingsProps = {
  /** A page id, or an earlier one; settingsRegistry.ts resolves it. */
  initialPage?: SettingsPage;
  /** A setting to scroll to, highlight and focus on the page that opens, as a search result is. */
  initialSetting?: string;
  /** A recently closed page to restore when no explicit page is requested. */
  recoveredPage?: SettingsPageId;
  /** Reports the active page, or undefined when the phone menu is shown. */
  onActivePageChange?: (page: SettingsPageId | undefined) => void;
  requestClose: () => void;
};

type PageContentProps = {
  page: SettingsPageId;
  requestClose: () => void;
  /** Closes the whole dialog, for pages that navigate away from Settings. */
  closeDialog: () => void;
};

const LazyThisMacSettingsPage = lazy(() =>
  import('./pages/ThisMac').then((mod) => ({ default: mod.ThisMac }))
);

function SettingsPageContent({ page, requestClose, closeDialog }: PageContentProps) {
  switch (page) {
    case 'account':
      return <Account requestClose={requestClose} />;
    case 'notifications':
      return <Notifications requestClose={requestClose} />;
    case 'privacy':
      return <PrivacySecurity requestClose={requestClose} />;
    case 'apple-watch':
      return <AppleWatch requestClose={requestClose} />;
    case 'appearance':
      return <Appearance requestClose={requestClose} />;
    case 'chats':
      return <Chats requestClose={requestClose} />;
    case 'archived-rooms':
      return <ArchivedRooms requestClose={requestClose} onNavigate={closeDialog} />;
    case 'sidebar':
      return <Sidebar requestClose={requestClose} />;
    case 'plugins':
      return <Plugins requestClose={requestClose} />;
    case 'language':
      return <LanguageRegion requestClose={requestClose} />;
    case 'mindroom':
      return <MindroomSettingsPage requestClose={requestClose} onNavigate={closeDialog} />;
    case 'thisMac':
      return <LazyThisMacSettingsPage requestClose={requestClose} />;
    case 'mindroom.local-mindroom':
      return <LocalMindroom requestClose={requestClose} onNavigate={closeDialog} />;
    case 'storage':
      return <StorageOffline requestClose={requestClose} />;
    case 'server-accounts':
      return <ServerAccounts requestClose={requestClose} />;
    case 'developer-tools':
      return <DeveloperTools requestClose={requestClose} />;
    case 'about':
      return <About requestClose={requestClose} closeDialog={closeDialog} />;
  }
}

function SettingsPageDetail({
  children,
  target,
}: {
  children: ReactNode;
  target?: SettingsTarget;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  // Inside Suspense, so the reveal timeout starts when the page mounts, not during chunk loading.
  useEffect(() => (target ? revealSetting(pageRef.current, target.id) : undefined), [target]);

  return (
    <div ref={pageRef} style={{ display: 'contents' }}>
      <SettingsTargetContext value={target}>{children}</SettingsTargetContext>
    </div>
  );
}

const GROUP_HEADING_STYLE = { minHeight: 0 };

type SettingsMenuListProps = {
  items: SettingsMenuItem[];
  activePage: SettingsPage | undefined;
  onSelect: (page: SettingsPageId) => void;
};

/** The pages under their group headings, with the current page marked. */
function SettingsMenuList({ items, activePage, onSelect }: SettingsMenuListProps) {
  const { t } = useTranslation();
  const groups = SETTINGS_GROUPS.map((group) => ({
    ...group,
    items: items.filter((item) => item.group === group.id),
  })).filter((group) => group.items.length > 0);

  return (
    <div className={SettingsMenu}>
      {groups.map((group) => (
        <div
          key={group.id}
          role="group"
          aria-labelledby={`settings-group-${group.id}`}
          className={SettingsMenuGroup}
        >
          <NavCategoryHeader style={GROUP_HEADING_STYLE}>
            <Text
              id={`settings-group-${group.id}`}
              as="span"
              size="T200"
              priority="400"
              className={SettingsMenuGroupLabel}
            >
              {t(group.labelKey)}
            </Text>
          </NavCategoryHeader>
          {group.items.map(({ page, name, icon }) => {
            const current = page === activePage;
            return (
              <MenuItem
                key={page}
                size="300"
                radii="400"
                variant={current ? 'Primary' : 'Background'}
                fill={current ? 'Soft' : 'None'}
                className={SettingsNavRow}
                before={<Icon size="100" src={icon} />}
                aria-pressed={current}
                onClick={() => onSelect(page)}
              >
                <Text as="span" size="T300">
                  {name}
                </Text>
              </MenuItem>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function LogoutButton() {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const dismiss = () => setConfirming(false);

  // A row like the menu's, in the danger color, under the menu.
  return (
    <div className={SettingsMenuFooter}>
      <MenuItem
        size="300"
        radii="400"
        variant="Critical"
        className={SettingsNavRow}
        before={<Icon size="100" src={Icons.Power} />}
        onClick={() => setConfirming(true)}
      >
        <Text as="span" size="T300">
          {t('settings.logout')}
        </Text>
      </MenuItem>
      <ModalLayer open={confirming} onClose={dismiss} aria-labelledby={LOGOUT_DIALOG_TITLE_ID}>
        <LogoutDialog inModalLayer handleClose={dismiss} />
      </ModalLayer>
    </div>
  );
}

/**
 * The settings dialog: the page menu under its search field, grouped as settingsRegistry.ts says,
 * beside the selected page. On phones the menu and the page take turns.
 */
export function Settings({
  initialPage,
  initialSetting,
  recoveredPage,
  onActivePageChange,
  requestClose,
}: SettingsProps) {
  const { t } = useTranslation();
  const viewport = useScreenSizeContext();
  const context = useSettingsContext();
  const clientConfig = useClientConfig();
  const [activePage, setActivePage] = useState<SettingsPageId | undefined>(() =>
    resolveSettingsInitialPage(initialPage, viewport, context, recoveredPage)
  );
  const [requestedPage] = useState(() => resolveSettingsPageId(initialPage));
  const requestedPageShown =
    requestedPage !== undefined && isSettingsPageShown(requestedPage, context);
  const initialPageResolvedRef = useRef(requestedPage === undefined || requestedPageShown);
  const userNavigatedRef = useRef(false);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<SettingsTarget | undefined>(() =>
    initialSetting ? { id: initialSetting, seq: 0 } : undefined
  );
  const searchValues = useSettingsSearchValues();
  const offeredPlugins = useMemo(
    () => registeredPlugins.filter((plugin) => isPluginEnabled(clientConfig, plugin.id)),
    [clientConfig]
  );
  const pluginRailTabs = usePluginRailTabs(registeredPlugins, usePluginClientConfig());
  const results = searchSettings(
    query,
    getShownSettings(context),
    // defaultValue only selects the TypeScript overload; keys exist in English (not a fallback).
    (key, values) => t(key, { ...values, defaultValue: key }),
    searchValues,
    offeredPlugins,
    pluginRailTabs
  );

  const selectPage = useCallback((page: SettingsPageId) => {
    userNavigatedRef.current = true;
    setActivePage(page);
    setTarget(undefined);
  }, []);
  const openResult = useCallback((result: SettingsSearchResult) => {
    userNavigatedRef.current = true;
    setActivePage(result.setting.page);
    setTarget((previous) => ({ id: result.setting.id, seq: (previous?.seq ?? 0) + 1 }));
  }, []);

  // A cold deep link can arrive before meeting capture support is known.
  useEffect(() => {
    if (initialPageResolvedRef.current || userNavigatedRef.current || !requestedPageShown) return;
    initialPageResolvedRef.current = true;
    setActivePage(requestedPage);
    if (initialSetting) {
      setTarget((previous) => ({ id: initialSetting, seq: (previous?.seq ?? 0) + 1 }));
    }
  }, [initialSetting, requestedPage, requestedPageShown]);

  useEffect(() => {
    onActivePageChange?.(activePage);
  }, [activePage, onActivePageChange]);

  const {
    desktopAccess,
    hasPlugins,
    localMindroom,
    meetingCapture,
    native,
    nativeIOS,
    serverAdmin,
  } = context;
  const menuItems = useMemo(
    () =>
      getSettingsMenuItems(
        {
          desktopAccess,
          hasPlugins,
          localMindroom,
          meetingCapture,
          native,
          nativeIOS,
          serverAdmin,
        },
        t
      ),
    [desktopAccess, hasPlugins, localMindroom, meetingCapture, native, nativeIOS, serverAdmin, t]
  );
  const isMobile = viewport === ScreenSize.Mobile;

  const stepBack = useCallback(() => {
    userNavigatedRef.current = true;
    setActivePage(undefined);
  }, []);

  // On mobile a page closes back to the menu; on desktop it closes the dialog.
  const handlePageRequestClose = useCallback(
    () => (isMobile ? stepBack() : requestClose()),
    [isMobile, stepBack, requestClose]
  );

  useEffect(() => {
    if (!isMobile || activePage === undefined) return undefined;
    return registerSettingsStepBack(stepBack);
  }, [activePage, isMobile, stepBack]);

  // The sidebar title names the dialog. On phones its id follows the title into the page header.
  const titleId = useId();
  const dialogTitle = useMemo(() => ({ id: titleId, label: t('settings.title') }), [t, titleId]);
  const menuNamesDialog = !isMobile || activePage === undefined;
  const menuTitle = (
    <PageNavHeader className={SettingsMenuTitle}>
      <Text
        as={isMobile ? 'h1' : 'span'}
        id={menuNamesDialog ? titleId : undefined}
        data-dialog-title={menuNamesDialog ? '' : undefined}
        className={SettingsMenuHeading}
      >
        {dialogTitle.label}
      </Text>
      {isMobile && (
        <DialogCloseButton
          className={SettingsClose}
          label={t('featureUi.settings.emojisStickers.globalPacks.close')}
          onClick={requestClose}
        />
      )}
    </PageNavHeader>
  );
  // The menu scrolls beneath the search field; Logout stays below the list.
  const nav = (
    <PageNav size="300" label={dialogTitle.label} className={SettingsNav}>
      <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
        <SettingsSearch
          query={query}
          onQueryChange={setQuery}
          results={results}
          onChoose={openResult}
          title={menuTitle}
          keyHint={!isMobile}
        >
          <SettingsMenuList items={menuItems} activePage={activePage} onSelect={selectPage} />
        </SettingsSearch>
        <LogoutButton />
      </Box>
    </PageNav>
  );

  const content =
    activePage === undefined ? undefined : (
      <SettingsPageDetail target={target}>
        <SettingsPageContent
          page={activePage}
          requestClose={handlePageRequestClose}
          closeDialog={requestClose}
        />
      </SettingsPageDetail>
    );
  const detail = content && (
    <SettingsBreadcrumbRoot value={dialogTitle}>
      {activePage === 'thisMac' ? (
        <Suspense
          fallback={
            <SettingsPageFrame
              title={t('featureUi.desktopAccess.settings.title')}
              requestClose={handlePageRequestClose}
            >
              <Spinner size="200" aria-hidden />
            </SettingsPageFrame>
          }
        >
          {content}
        </Suspense>
      ) : (
        content
      )}
    </SettingsBreadcrumbRoot>
  );

  return (
    <PageRoot nav={isMobile ? null : nav}>
      <PhoneSwipeBackStage
        enabled={isMobile && activePage !== undefined}
        activeKey={activePage}
        under={isMobile ? nav : null}
        detail={detail}
        onBack={handlePageRequestClose}
      />
    </PageRoot>
  );
}
