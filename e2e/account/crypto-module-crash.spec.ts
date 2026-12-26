import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, getSecondaryCredentials } from '../env';
import { expectActiveStoredUsername, getStoredSessionByUsername } from '../helpers/accounts';
import {
  chooseFromAccountMenu,
  expectLoggedInShellStable,
  loginWithPassword,
} from '../helpers/auth';

// The page has one instance of the encryption module. Once it has crashed, each account started in
// that page fails, until a reload brings a new instance. What crashed it on a real phone is unknown;
// here invalid calls use up the module's stack, after which its valid calls fail too.

type CryptoExports = { userid_new: (pointer: number, length: number) => number };

const captureCryptoModule = () => {
  const keep = <T extends WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource>(
    result: T
  ): T => {
    const { exports } = 'instance' in result ? result.instance : result;
    if ('userid_new' in exports) Object.assign(window, { cryptoExports: exports });
    return result;
  };
  const { instantiate, instantiateStreaming } = WebAssembly;
  Object.assign(WebAssembly, {
    instantiate: async (...args: Parameters<typeof instantiate>) =>
      keep(await instantiate(...args)),
    instantiateStreaming: async (...args: Parameters<typeof instantiateStreaming>) =>
      keep(await instantiateStreaming(...args)),
  });
};

const crashCryptoModule = (page: Page) =>
  page.evaluate(() => {
    const { cryptoExports } = window as unknown as { cryptoExports: CryptoExports };
    for (let call = 0; call < 20_000; call += 1) {
      try {
        cryptoExports.userid_new(0xfffffff0, 100);
      } catch {
        // Each failed call leaves a little less of the module's stack.
      }
    }
  });

const switchAccount = async (page: Page, username: string) => {
  const { userId } = await getStoredSessionByUsername(page, username);
  await chooseFromAccountMenu(page, new RegExp(userId));
};

test('an account opens after the encryption module crashed', async ({ page }) => {
  test.slow();
  const primary = getPrimaryCredentials();
  const secondary = getSecondaryCredentials();
  test.skip(!secondary, 'Set E2E_SECOND_USERNAME and E2E_SECOND_PASSWORD.');
  const homeserver = getHomeserver();
  await page.addInitScript(captureCryptoModule);
  await loginWithPassword(page, { homeserver, ...primary });
  await expectLoggedInShellStable(page);
  await chooseFromAccountMenu(page, 'Add account');
  await loginWithPassword(page, { homeserver, ...secondary!, addAccount: true });
  await expectLoggedInShellStable(page);

  let loads = 0;
  page.on('domcontentloaded', () => {
    loads += 1;
  });
  const failure = page.getByText(/^Failed to start account/);

  await crashCryptoModule(page);
  await switchAccount(page, primary.username);
  await expect.poll(() => loads).toBe(1);
  await expectLoggedInShellStable(page);
  await expectActiveStoredUsername(page, primary.username);
  expect(loads).toBe(1);

  // A second crash within a minute must not reload in a loop: the person decides.
  await crashCryptoModule(page);
  await switchAccount(page, secondary!.username);
  await expect(failure).toBeVisible();
  expect(loads).toBe(1);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => loads).toBe(2);
  await expectLoggedInShellStable(page);
  await expectActiveStoredUsername(page, secondary!.username);
  await expect(failure).toHaveCount(0);
});
