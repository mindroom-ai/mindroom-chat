import { expect, test } from '@playwright/test';
import { getHomeserver } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { DISPOSABLE_HOMESERVER, registerDisposableUser } from '../helpers/disposableAccounts';
import { createPrivateRoom, setAccountData } from '../helpers/matrix';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { roomHeader } from '../helpers/roomMenu';

test.describe('live shell i18n', () => {
  test('sidebar, thread navigation, and command palette follow the app language', async ({
    page,
  }) => {
    test.slow();

    const homeserver = getHomeserver();
    if (process.env.E2E_HOMESERVER !== undefined || process.env.E2E_USERNAME) {
      expect(homeserver, 'Live i18n requires the disposable homeserver').toBe(
        DISPOSABLE_HOMESERVER
      );
    }
    // Global setup publishes the username only after provisioning the local accounts.
    test.skip(!process.env.E2E_USERNAME, 'No live Matrix homeserver available');
    const { accessToken, userId, username, password } = await registerDisposableUser(
      `i18n_shell_${Date.now().toString(36)}`,
      'i18n-shell-spec-password'
    );
    const roomId = await createPrivateRoom(homeserver, accessToken, {
      name: 'Localized room search',
    });
    // Turn on the rail's Threads and command palette buttons to check their labels too.
    await setAccountData(homeserver, accessToken, userId, 'io.mindroom.settings', {
      showThreadsInSidebar: true,
      showSearchInSidebar: true,
    });
    await loginWithPassword(page, { homeserver, username, password });

    const labels = {
      en: {
        home: 'Home',
        find: 'Find anything',
        openPalette: 'Open command palette',
        palette: 'Command palette',
        actionsTab: 'Actions',
        settings: 'Open Settings',
        more: 'More Options',
        search: 'Message Search',
      },
      de: {
        home: 'Startseite',
        find: 'Alles finden',
        openPalette: 'Befehlspalette öffnen',
        palette: 'Befehlspalette',
        actionsTab: 'Aktionen',
        settings: 'Einstellungen öffnen',
        more: 'Weitere Optionen',
        search: 'Nachrichtensuche',
      },
      nl: {
        home: 'Home',
        find: 'Alles vinden',
        openPalette: 'Commandopalet openen',
        palette: 'Commandopalet',
        actionsTab: 'Acties',
        settings: 'Instellingen openen',
        more: 'Meer opties',
        search: 'Berichten zoeken',
      },
    } as const;
    const roomSearchQuery = `?${new URLSearchParams({ rooms: roomId })}`;
    /* eslint-disable no-await-in-loop -- The same signed-in shell changes language in order. */
    for (const [language, locale] of Object.entries(labels)) {
      const { home, find, openPalette, palette, actionsTab, settings, more, search } = locale;
      if (language !== 'en') {
        await page.evaluate((locale) => localStorage.setItem('i18nextLng', locale), language);
        await page.goto('/home/');
      }
      const homeNav = page.getByRole('navigation', { name: home, exact: true });
      const homeSearch = homeNav.getByRole('button', { name: find, exact: true });
      const railSearch = page.getByRole('button', { name: openPalette, exact: true });
      await expect(page.getByRole('button', { name: 'Threads', exact: true })).toBeVisible(
        language === 'en' ? undefined : { timeout: 30_000 }
      );
      await expect(
        homeNav.getByRole('heading', { level: 2, name: home, exact: true })
      ).toBeVisible();
      await expect(railSearch).toBeVisible();

      const dialog = page.getByRole('dialog', { name: palette, exact: true });
      const input = dialog.getByRole('combobox', { name: palette, exact: true });
      await homeSearch.click();
      await expect(input).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      if (language === 'en') await pressPaletteShortcut(page);
      else await railSearch.click();
      await expect(input).toBeFocused();
      await dialog.getByRole('tab', { name: actionsTab, exact: true }).click();
      await expect(dialog.getByText(settings, { exact: true })).toBeVisible();
      if (language !== 'en')
        await page.screenshot({ path: `ui-audit/i18n-shell-${language}-palette.png` });
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      await page.goto(`/home/${encodeURIComponent(roomId)}`);
      await roomHeader(page).getByRole('button', { name: more, exact: true }).click();
      await page.getByRole('menuitem', { name: search, exact: true }).click();
      await expect(page).toHaveURL(
        (url) => url.pathname === '/home/search/' && url.search === roomSearchQuery
      );
      await expect(
        page.getByRole('heading', { level: 1, name: search, exact: true })
      ).toBeVisible();
    }
    /* eslint-enable no-await-in-loop */
  });
});
