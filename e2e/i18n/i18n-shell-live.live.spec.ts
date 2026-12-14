import { expect, test } from '@playwright/test';
import { getHomeserver } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { DISPOSABLE_HOMESERVER, registerDisposableUser } from '../helpers/disposableAccounts';
import { createPrivateRoom, setAccountData } from '../helpers/matrix';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { roomHeader } from '../helpers/roomMenu';

const hasCredentials = !!process.env.E2E_USERNAME;

test.describe('live shell i18n', () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');

  test('sidebar, thread navigation, and command palette follow the app language', async ({
    page,
  }) => {
    test.slow();

    const homeserver = getHomeserver();
    expect(homeserver, 'Live i18n requires the disposable homeserver').toBe(DISPOSABLE_HOMESERVER);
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
        shell: ['Home', 'Find anything', 'Open command palette', 'Command palette'],
        actions: ['Actions', 'Open Settings'],
        menu: ['More Options', 'Message Search'],
      },
      de: {
        shell: ['Startseite', 'Alles finden', 'Befehlspalette öffnen', 'Befehlspalette'],
        actions: ['Aktionen', 'Einstellungen öffnen'],
        menu: ['Weitere Optionen', 'Nachrichtensuche'],
      },
      nl: {
        shell: ['Home', 'Alles vinden', 'Commandopalet openen', 'Commandopalet'],
        actions: ['Acties', 'Instellingen openen'],
        menu: ['Meer opties', 'Berichten zoeken'],
      },
    } as const;
    /* eslint-disable no-await-in-loop -- The same signed-in shell changes language in order. */
    for (const [language, { shell, actions, menu }] of Object.entries(labels)) {
      const [home, find, openPalette, palette] = shell;
      const [actionsTab, settings] = actions;
      const [more, search] = menu;
      if (language !== 'en') {
        await page.evaluate((locale) => localStorage.setItem('i18nextLng', locale), language);
        await page.goto('/home/');
      }
      const homeNav = page.getByRole('navigation', { name: home, exact: true });
      const homeSearch = homeNav.getByRole('button', { name: find, exact: true });
      const railSearch = page.getByRole('button', { name: openPalette, exact: true });
      await expect(page.getByRole('button', { name: 'Threads', exact: true })).toBeVisible({
        timeout: 30_000,
      });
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
        new RegExp(`/search/\\?${new URLSearchParams({ rooms: roomId })}$`)
      );
    }
    /* eslint-enable no-await-in-loop */
  });
});
