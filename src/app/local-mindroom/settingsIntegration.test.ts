import { describe, expect, it } from 'vitest';
import { type TFunction } from 'i18next';
import { ScreenSize } from '../lib/hooks/useScreenSize';
import type { SettingsPageContext } from '../preferences/settingsRegistry';
import { SettingsPages } from '../navigation/settingsPages';
import { getSettingsMenuItems, resolveSettingsInitialPage } from '../settings/settingsMenu';
import { translateFromEn } from '../../test/utils/i18n';
import { LOCAL_MINDROOM_SETTINGS_PAGE } from './settingsPage';

const t = translateFromEn as unknown as TFunction;
const WEB = {
  native: false,
  nativeIOS: false,
  localMindroom: false,
  serverAdmin: false,
  hasPlugins: false,
  desktopAccess: false,
  meetingCapture: false,
} satisfies SettingsPageContext;

describe('getSettingsMenuItems', () => {
  it('omits the Local MindRoom entry when disabled', () => {
    const items = getSettingsMenuItems(WEB, t);

    expect(items.some((item) => item.page === LOCAL_MINDROOM_SETTINGS_PAGE)).toBe(false);
  });

  it('keeps the Local MindRoom entry when enabled', () => {
    const items = getSettingsMenuItems({ ...WEB, localMindroom: true }, t);

    expect(items.find((item) => item.page === LOCAL_MINDROOM_SETTINGS_PAGE)).toMatchObject({
      name: 'Local MindRoom',
    });
  });

  it('translates the base entries through t()', () => {
    const items = getSettingsMenuItems(WEB, t);

    expect(items.map((item) => item.name)).toEqual([
      'Account',
      'Notifications',
      'Privacy & security',
      'Appearance',
      'Chats',
      'Archived Rooms',
      'Sidebar',
      'Language & region',
      'Agents & servers',
      'Storage & offline',
      'Developer Tools',
      'About',
    ]);
  });

  it('shows Server accounts to server administrators only', () => {
    const shown = (serverAdmin: boolean) =>
      getSettingsMenuItems({ ...WEB, serverAdmin }, t).find(
        (item) => item.page === 'server-accounts'
      );

    expect(shown(false)).toBeUndefined();
    expect(shown(true)).toMatchObject({ name: 'Server accounts', group: 'system' });
  });

  it('keeps Agents & servers on native apps', () => {
    const items = getSettingsMenuItems({ ...WEB, native: true }, t);

    expect(items.find((item) => item.page === SettingsPages.MindroomPage)).toMatchObject({
      name: 'Agents & servers',
      group: 'mindroom',
    });
  });

  it('shows Plugins under app between Sidebar and Language when hasPlugins is true', () => {
    const withoutPlugins = getSettingsMenuItems(WEB, t);
    expect(withoutPlugins.some((item) => item.page === SettingsPages.PluginsPage)).toBe(false);

    const withPlugins = getSettingsMenuItems({ ...WEB, hasPlugins: true }, t);
    const pages = withPlugins.map((item) => item.page);
    expect(withPlugins.find((item) => item.page === SettingsPages.PluginsPage)).toMatchObject({
      name: 'Plugins',
      group: 'app',
    });
    expect(pages.indexOf(SettingsPages.PluginsPage)).toBe(
      pages.indexOf(SettingsPages.SidebarPage) + 1
    );
    expect(pages.indexOf(SettingsPages.LanguagePage)).toBe(
      pages.indexOf(SettingsPages.PluginsPage) + 1
    );
  });

  const macCapabilities = [
    { desktopAccess: false, meetingCapture: false },
    { desktopAccess: true, meetingCapture: false },
    { desktopAccess: false, meetingCapture: true },
    { desktopAccess: true, meetingCapture: true },
  ];

  it.each(macCapabilities)('only offers This Mac with desktop capabilities: %o', (capabilities) => {
    const context = { ...WEB, ...capabilities, native: true, localMindroom: true };
    const items = getSettingsMenuItems(context, t);
    const item = items.find(({ page }) => page === SettingsPages.ThisMacPage);
    if (capabilities.desktopAccess || capabilities.meetingCapture) {
      expect(item).toMatchObject({ name: 'This Mac', group: 'mindroom' });
      const pages = items.map(({ page }) => page);
      expect(pages.indexOf(SettingsPages.ThisMacPage)).toBe(
        pages.indexOf(SettingsPages.MindroomPage) + 1
      );
      expect(pages.indexOf(LOCAL_MINDROOM_SETTINGS_PAGE)).toBe(
        pages.indexOf(SettingsPages.ThisMacPage) + 1
      );
    } else {
      expect(item).toBeUndefined();
    }
  });
});

describe('resolveSettingsInitialPage', () => {
  it('preserves an explicit page request', () => {
    expect(resolveSettingsInitialPage(SettingsPages.PrivacyPage, ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.PrivacyPage
    );
  });

  it('opens the page that took over an earlier page id', () => {
    expect(resolveSettingsInitialPage('general', ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.AppearancePage
    );
    expect(resolveSettingsInitialPage('devices', ScreenSize.Mobile, WEB)).toBe(
      SettingsPages.PrivacyPage
    );
    expect(resolveSettingsInitialPage('connections', ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.MindroomPage
    );
    expect(resolveSettingsInitialPage('computers', ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.MindroomPage
    );
  });

  it('keeps the explicit fallback when Local MindRoom is requested but disabled', () => {
    expect(
      resolveSettingsInitialPage(
        LOCAL_MINDROOM_SETTINGS_PAGE,
        ScreenSize.Desktop,
        WEB,
        SettingsPages.PrivacyPage
      )
    ).toBe(SettingsPages.AppearancePage);
  });

  it('opens Server accounts for a server administrator, and the default page for anyone else', () => {
    const open = (serverAdmin: boolean) =>
      resolveSettingsInitialPage('server-accounts', ScreenSize.Desktop, { ...WEB, serverAdmin });

    expect(open(true)).toBe('server-accounts');
    expect(open(false)).toBe(SettingsPages.AppearancePage);
  });

  it('opens Plugins only when hasPlugins is true', () => {
    expect(
      resolveSettingsInitialPage(SettingsPages.PluginsPage, ScreenSize.Desktop, {
        ...WEB,
        hasPlugins: true,
      })
    ).toBe(SettingsPages.PluginsPage);
    expect(resolveSettingsInitialPage(SettingsPages.PluginsPage, ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.AppearancePage
    );
  });

  it('opens This Mac by id or alias for meeting-only desktops, but falls back without support', () => {
    const meetingOnly = { ...WEB, native: true, meetingCapture: true };
    expect(
      resolveSettingsInitialPage(SettingsPages.ThisMacPage, ScreenSize.Desktop, meetingOnly)
    ).toBe(SettingsPages.ThisMacPage);
    expect(resolveSettingsInitialPage('mac', ScreenSize.Mobile, meetingOnly)).toBe(
      SettingsPages.ThisMacPage
    );
    expect(resolveSettingsInitialPage('mac', ScreenSize.Desktop, WEB)).toBe(
      SettingsPages.AppearancePage
    );
  });

  it.each([
    [ScreenSize.Desktop, SettingsPages.AppearancePage],
    [ScreenSize.Mobile, undefined],
  ])('recovers only a shown page on %s', (screen, fallback) => {
    const resolve = (showLocalMindroom: boolean) =>
      resolveSettingsInitialPage(
        undefined,
        screen,
        { ...WEB, localMindroom: showLocalMindroom },
        LOCAL_MINDROOM_SETTINGS_PAGE
      );
    expect(resolve(true)).toBe(LOCAL_MINDROOM_SETTINGS_PAGE);
    expect(resolve(false)).toBe(fallback);
  });

  it('keeps mobile settings closed when no initial page is requested', () => {
    expect(resolveSettingsInitialPage(undefined, ScreenSize.Mobile, WEB)).toBeUndefined();
  });
});
