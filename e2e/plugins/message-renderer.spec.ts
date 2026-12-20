import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createClient, MsgType } from 'matrix-js-sdk';
import {
  devices,
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';
import {
  activeAccountButton,
  activeAccountButtonNamePattern,
  chooseFromAccountMenu,
  loginWithPassword,
  waitForLoggedInShell,
} from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { buildLoginPath } from '../env';
import { seedSettings } from '../helpers/designChoices';
import { png } from '../helpers/busyThreadRoom';
import { createRoom } from '../helpers/createRoom';
import {
  contrastRatio,
  pixelDifference,
  sampleScreenshot,
  type Rgba,
} from '../helpers/glassVisual';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { serveBuild } from '../helpers/staticBuildServer';
import { threadOverview } from '../helpers/threadOverview';
import { buildPollStartContent } from '../../src/app/event-store/polls/pollProtocol';
import { SUBMISSION_CONTENT_KEY } from '../../src/app/matrix/protocol/submission';

// A production build with the example client plugin (src/app/plugins/__fixtures__/example-plugin),
// served as a deployment serves it, against the disposable homeserver. A MindRoom agent's reply that
// carries the plugin's content key renders through the plugin, with the label from the plugin's
// config.json section; a person's message with the same key renders as the app renders it.
// `?plugins=off`, on the page itself or on the sign-in page the session started from, and
// `plugins.example.enabled: false` show the app's own rendering of the reply instead. A second
// plugin installed its own copy of a package the app bundles too, which the build accepts as the
// plugin's. Without a label in config.json the plugin shows its own, from its strings: English, and
// German once the app's language is German, without a reload, also in a reply that rendered while
// the plugin's German strings were still loading. The plugin's pages open from their links, one
// with the app's rail and one filling the window; an unknown plugin's page, and the example's with
// `?plugins=off` or `enabled: false`, say "Page not found" where they are. Activity (the bell's
// popover and its page) and All Threads preview an agent's greeting through the plugin,
// in German too once the app is, and a person's as its body. An agent greeting that starts a
// thread becomes its title. With the plugin off, the cards show the bodies instead.
// Set PLUGIN_SHOTS=<directory> to save screenshots.
const PLUGIN = resolve('src/app/plugins/__fixtures__/example-plugin');
const PASSWORD = 'client-plugin-password';
const RUN = Date.now().toString(36);
const GREETING = 'Hello from the example plugin';
const GERMAN_LABEL = 'Beispiel-Plugin';
const AGENT_BODY = 'Plain body of the agent reply';
const PERSON_BODY = 'Plain body of a person';
const ROW_GREETING = 'Hello from a row';
const ROW_AGENT_BODY = 'Plain body of the agent row reply';
const ROW_PERSON_BODY = 'Plain body of the person row reply';
const CARD_GREETING = 'A thread from a greeting';
const CARD_BODY = 'Plain body of the greeting root';
const AGENT_ROOT = `Thread with an agent greeting ${RUN}`;
const PERSON_ROOT = `Thread with a person greeting ${RUN}`;

test.use({ viewport: { width: 1280, height: 800 } });
test.describe.configure({ mode: 'serial' });

type Seed = {
  person: DisposableUser;
  other: DisposableUser;
  agent: Awaited<ReturnType<typeof registerAgentAccount>>;
  roomId: string;
  rootId: string;
  agentReplyId: string;
  personMessageId: string;
};

type MatrixSender = { accessToken: string };

const sendTextIn =
  (roomId: string) =>
  ({ accessToken }: MatrixSender, body: string, extra: Record<string, unknown> = {}) =>
    sendRoomMessage(HOMESERVER, accessToken, roomId, { msgtype: 'm.text', body, ...extra });

const threadRelation = (rootId: string) => ({
  'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
});

const finishingEdit = (replyId: string, body: string, extra: Record<string, unknown> = {}) => ({
  'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
  'm.new_content': { msgtype: 'm.text', body, ...extra, 'io.mindroom.stream_status': 'completed' },
});

let build: string | undefined;
let ownPackages: string | undefined;
let shippedConfig: Record<string, unknown> = {};
let seeded: Seed | undefined;

test.beforeAll(async () => {
  if (!(await disposableHomeserverIsUp())) return;
  test.setTimeout(10 * 60_000);
  build = mkdtempSync(join(tmpdir(), 'mindroom-plugin-build-'));
  ownPackages = mkdtempSync(join(tmpdir(), 'mindroom-plugin-own-packages-'));
  cpSync(resolve('node_modules/linkifyjs'), join(ownPackages, 'node_modules/linkifyjs'), {
    recursive: true,
  });
  writeFileSync(
    join(ownPackages, 'package.json'),
    JSON.stringify({
      name: 'own-packages-plugin',
      version: '1.0.0',
      mindroomClientPlugin: { id: 'own-packages', apiVersion: 1, entry: './index.js' },
    })
  );
  // The third-party notices read a plugin's installed packages from its lockfile.
  const { version: linkifyVersion } = JSON.parse(
    readFileSync(resolve('node_modules/linkifyjs/package.json'), 'utf8')
  ) as { version: string };
  writeFileSync(
    join(ownPackages, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/linkifyjs': { version: linkifyVersion } },
    })
  );
  writeFileSync(
    join(ownPackages, 'index.js'),
    "import { find } from 'linkifyjs';\nexport default { messageRenderers: [], find };\n"
  );
  const result = spawnSync('npx', ['vite', 'build', '--outDir', build, '--emptyOutDir'], {
    env: { ...process.env, MINDROOM_CLIENT_PLUGINS: `${PLUGIN},${ownPackages}` },
    encoding: 'utf8',
    timeout: 9 * 60_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `the build with the plugins failed:\n${(result.stderr || result.stdout).slice(-3000)}`
    );
  }
  shippedConfig = JSON.parse(readFileSync(join(build, 'config.json'), 'utf8'));

  const person = await registerDisposableUser(`plugin_person_${RUN}`, PASSWORD);
  const other = await registerDisposableUser(`plugin_other_${RUN}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, 'greeter');
  const roomId = await createRoom(HOMESERVER, person.accessToken, {
    name: 'Plugin room',
    invite: [agent.userId, other.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await joinRoom(HOMESERVER, other.accessToken, roomId);
  const send = sendTextIn(roomId);
  const rootId = await send(person, 'Greet me, please.');
  const inThread = threadRelation(rootId);
  const agentReplyId = await send(agent, AGENT_BODY, {
    'com.example.greeting': { text: GREETING },
    ...inThread,
  });
  const personMessageId = await send(person, PERSON_BODY, {
    'com.example.greeting': { text: 'Not from an agent' },
    ...inThread,
  });
  seeded = { person, other, agent, roomId, rootId, agentReplyId, personMessageId };

  // The rows' threads: an agent's greeting reply, a person's, and a thread a greeting starts.
  const agentRoot = await send(person, AGENT_ROOT);
  await send(agent, ROW_AGENT_BODY, {
    'com.example.greeting': { text: ROW_GREETING },
    ...threadRelation(agentRoot),
  });
  const personRoot = await send(person, PERSON_ROOT);
  await send(other, ROW_PERSON_BODY, {
    'com.example.greeting': { text: ROW_GREETING },
    ...threadRelation(personRoot),
  });
  const cardRoot = await send(agent, CARD_BODY, {
    'com.example.greeting': { text: CARD_GREETING },
  });
  await send(person, 'Thanks for the greeting', threadRelation(cardRoot));
  await send(other, 'Glad to see it', threadRelation(cardRoot));
});

test.afterAll(() => {
  for (const dir of [build, ownPackages]) if (dir) rmSync(dir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/**
 * Serves the build, with `plugins` as config.json's plugin sections, on a new origin, and runs
 * `check` in a page of a new browser context there.
 */
const onBuild = async <T>(
  browser: Browser,
  plugins: Record<string, unknown>,
  check: (page: Page, data: Seed) => Promise<T>,
  options: BrowserContextOptions = {}
) => {
  writeFileSync(join(build!, 'config.json'), JSON.stringify({ ...shippedConfig, plugins }));
  const server = await serveBuild(build!);
  const context = await browser.newContext({ ...options, baseURL: server.origin });
  const page = await context.newPage();
  try {
    return await check(page, seeded!);
  } finally {
    await context.close();
    await server.close();
  }
};

const signIn = (page: Page, { person }: Seed) =>
  loginWithPassword(page, { homeserver: HOMESERVER, ...person });

const threadPath = ({ roomId, rootId }: Seed) =>
  `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`;

const shot = async (page: Page, name: string) => {
  const directory = process.env.PLUGIN_SHOTS;
  if (directory) await page.screenshot({ path: `${directory}/${name}.png` });
};

const row = (page: Page, eventId: string) => page.locator(`[data-message-id="${eventId}"]`);

/** Waits for the thread's replies, then returns the agent's reply row. */
const agentReply = async (page: Page, data: Seed) => {
  await expect(row(page, data.personMessageId)).toContainText(PERSON_BODY, { timeout: 60_000 });
  return row(page, data.agentReplyId);
};

const expectCoreRendering = async (page: Page, data: Seed, name: string) => {
  const reply = await agentReply(page, data);
  await expect(reply).toContainText(AGENT_BODY);
  await expect(reply.locator('[data-example-plugin]')).toHaveCount(0);
  await shot(page, name);
};

test("an agent's reply renders through the plugin, a person's message as the app renders it", ({
  browser,
}) =>
  onBuild(browser, { example: { label: 'From config' } }, async (page, data) => {
    await signIn(page, data);
    await page.goto(threadPath(data));
    const reply = await agentReply(page, data);
    await expect(reply.locator('[data-example-plugin]')).toHaveText(`From config: ${GREETING}`);
    await expect(reply).not.toContainText(AGENT_BODY);
    await shot(page, 'plugin');
    const person = row(page, data.personMessageId);
    await expect(person.locator('[data-example-plugin]')).toHaveCount(0);
    await expect(person.locator('[data-find-searchable="body"]')).toHaveCSS('opacity', '1');
  }));

test('?plugins=off shows the reply as the app renders it', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    await signIn(page, data);
    await page.goto(`${threadPath(data)}&plugins=off`);
    await expectCoreRendering(page, data, 'plugins-off');
  }));

/** Opens `path` without loading the page again, as the app's own links go. */
const navigateInPage = (page: Page, path: string) =>
  page.evaluate((to) => {
    window.history.pushState(null, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);

test('?plugins=off on the sign-in page holds for the rest of that page load', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    await page.goto(`${buildLoginPath(HOMESERVER)}?plugins=off`);
    await page.locator('input[name="usernameInput"]').fill(data.person.username);
    await page.locator('input[name="passwordInput"]').fill(data.person.password);
    await page.evaluate(() => {
      (window as { pluginSpecLoad?: boolean }).pluginSpecLoad = true;
    });
    await page.getByRole('button', { name: 'Login' }).click();
    await waitForLoggedInShell(page);
    await navigateInPage(page, threadPath(data));
    await expectCoreRendering(page, data, 'plugins-off-from-sign-in');
    expect(await page.evaluate(() => (window as { pluginSpecLoad?: boolean }).pluginSpecLoad)).toBe(
      true
    );
    expect(new URL(page.url()).searchParams.get('plugins')).toBeNull();
  }));

test('plugins.example.enabled: false shows the reply as the app renders it', ({ browser }) =>
  onBuild(browser, { example: { enabled: false, label: 'From config' } }, async (page, data) => {
    await signIn(page, data);
    await page.goto(threadPath(data));
    await expectCoreRendering(page, data, 'plugin-disabled');
  }));

/** Picks `language` on the Language & region page of Settings, then closes Settings. */
const pickLanguage = async (page: Page, language: string) => {
  await chooseFromAccountMenu(page, 'Settings');
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: 'Language & region', exact: true })
    .click();
  await dialog.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('menuitemradio', { name: language, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
};

test("the plugin's label follows the language picked in Settings, without a reload", ({
  browser,
}) =>
  onBuild(browser, {}, async (page, data) => {
    await signIn(page, data);
    await page.goto(threadPath(data));
    const label = (await agentReply(page, data)).locator('[data-example-plugin]');
    await expect(label).toHaveText(`Example plugin: ${GREETING}`);
    await page.evaluate(() => {
      (window as { pluginSpecLoad?: boolean }).pluginSpecLoad = true;
    });

    await pickLanguage(page, 'Deutsch');
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    await expect(label).toHaveText(`${GERMAN_LABEL}: ${GREETING}`);
    await shot(page, 'plugin-german');
    expect(await page.evaluate(() => (window as { pluginSpecLoad?: boolean }).pluginSpecLoad)).toBe(
      true
    );
  }));

test("a reply that renders while the plugin's German strings load shows them when they arrive", ({
  browser,
}) =>
  onBuild(
    browser,
    {},
    async (page, data) => {
      await signIn(page, data);
      // The build's chunk of the plugin's German strings answers only once released.
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      await page.route('**/*.js', async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        if (body.includes(GERMAN_LABEL)) {
          held = true;
          await released;
        }
        await route.fulfill({ response, body });
      });
      await page.evaluate(() => localStorage.setItem('i18nextLng', 'de'));
      await page.goto(threadPath(data));

      const label = (await agentReply(page, data)).locator('[data-example-plugin]');
      await expect(page.locator('html')).toHaveAttribute('lang', 'de');
      await expect(label).toHaveText(`Example plugin: ${GREETING}`);
      await expect.poll(() => held).toBe(true);

      release();
      await expect(label).toHaveText(`${GERMAN_LABEL}: ${GREETING}`);
      await shot(page, 'plugin-german-late');
    },
    // Requests a service worker makes pass by the page's routes.
    { serviceWorkers: 'block' }
  ));

const rail = (page: Page) => page.getByRole('navigation', { name: 'Main', exact: true });
const examplePage = (page: Page) => page.locator('[data-example-page]');
const windowPage = (page: Page) => page.locator('[data-example-window-page]');

test("the plugin's pages open from their links, with the rail and filling the window", ({
  browser,
}) =>
  onBuild(browser, {}, async (page, data) => {
    await signIn(page, data);
    await page.evaluate(() => {
      localStorage.setItem(
        'settings',
        JSON.stringify({
          themeId: 'green-theme',
          useSystemTheme: false,
          applyThemeToConversations: false,
          conversationAppearance: 'light',
        })
      );
    });
    const expectReadingColors = async (heading: string) => {
      await expect(page.getByRole('main')).toHaveCSS('background-color', 'rgb(248, 248, 248)');
      await expect(page.getByRole('heading', { name: heading })).toHaveCSS(
        'color',
        'rgb(29, 28, 29)'
      );
    };
    await page.goto('/p/example/');
    await expect(examplePage(page)).toBeVisible({ timeout: 30_000 });
    await expect(rail(page)).toHaveAttribute('data-theme-kind', 'dark');
    await expectReadingColors('Example page');
    await shot(page, 'plugin-page');
    const toWindow = page.getByRole('link', { name: 'Fill the window' });
    await expect(toWindow).toHaveAttribute('href', '/p/example/window');
    await toWindow.click();
    await expect(windowPage(page)).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/p\/example\/window$/);
    await expect(rail(page)).toHaveCount(0);
    await expectReadingColors('Example window page');
    await shot(page, 'plugin-page-window');
    await page.getByRole('link', { name: 'Back to the rail' }).click();
    await expect(examplePage(page)).toBeVisible({ timeout: 30_000 });
    await expect(rail(page)).toBeVisible();
  }));

for (const [name, plugins, path] of [
  ['an unknown plugin', {}, '/p/unknown/'],
  ['?plugins=off', {}, '/p/example/?plugins=off'],
  ['plugins.example.enabled: false', { example: { enabled: false } }, '/p/example/'],
] as const) {
  test(`a plugin page says "Page not found" for ${name}`, ({ browser }) =>
    onBuild(browser, plugins, async (page, data) => {
      await signIn(page, data);
      await page.goto(path);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible({
        timeout: 30_000,
      });
      await expect(rail(page)).toBeVisible();
      await expect(examplePage(page)).toHaveCount(0);
      // It stays at the address: no redirect, and no space named "p".
      expect(new URL(page.url()).pathname).toBe(new URL(path, page.url()).pathname);
      await shot(page, `plugin-page-not-found-${name.replace(/\W+/g, '-')}`);
    }));
}

const allThreadCards = (page: Page) =>
  page.getByRole('main').locator('[data-space-threads-list] button[data-thread-root-id]');

const pluginRows = {
  agentReply: `Greeting: ${ROW_GREETING}`,
  cardTitle: `Greeting: ${CARD_GREETING}`,
  hidden: [ROW_AGENT_BODY, CARD_BODY],
};

const coreRows = {
  agentReply: ROW_AGENT_BODY,
  cardTitle: CARD_BODY,
  hidden: [`Greeting: ${ROW_GREETING}`, `Greeting: ${CARD_GREETING}`],
};

/** Checks previews in Activity's popover and page, then on the All Threads cards. */
const expectRows = async (
  page: Page,
  name: string,
  expected: { agentReply: string; cardTitle: string; hidden: string[] }
) => {
  const check = async (rows: Locator, place: string) => {
    await expect(rows.filter({ hasText: AGENT_ROOT })).toContainText(expected.agentReply, {
      timeout: 60_000,
    });
    await expect(rows.filter({ hasText: PERSON_ROOT })).toContainText(ROW_PERSON_BODY);
    await expect(rows.filter({ hasText: expected.cardTitle })).toHaveCount(1);
    for (const text of expected.hidden) await expect(rows.filter({ hasText: text })).toHaveCount(0);
    await shot(page, `${name}-${place}`);
  };
  const bell = page.getByRole('button', { name: /^Activity/ }).first();
  await bell.click();
  const popover = page.getByRole('dialog');
  await check(popover.locator('[data-activity-row]'), 'activity-popover');
  await page.keyboard.press('Escape');
  await page.goto('/activity/');
  await check(page.locator('[data-activity-list="page"] [data-activity-row]'), 'activity-page');
  await page.goto('/threads/');
  await check(allThreadCards(page), 'all-threads');
};

test("Activity and All Threads preview an agent's greeting through the plugin", ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    await signIn(page, data);
    await page.goto('/home/');
    await expectRows(page, 'rows', pluginRows);
  }));

test('All Threads previews follow the app language without a reload', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    await signIn(page, data);
    await page.goto('/threads/');
    const rows = allThreadCards(page);
    await expect(rows.filter({ hasText: AGENT_ROOT })).toContainText(`Greeting: ${ROW_GREETING}`, {
      timeout: 60_000,
    });
    await page.evaluate(() => {
      (window as { pluginSpecLoad?: boolean }).pluginSpecLoad = true;
    });
    await pickLanguage(page, 'Deutsch');
    await expect(rows.filter({ hasText: AGENT_ROOT })).toContainText(`Gruß: ${ROW_GREETING}`);
    await expect(rows.filter({ hasText: `Gruß: ${CARD_GREETING}` })).toHaveCount(1);
    await shot(page, 'rows-german-all-threads');
    // Activity's popover opens in the same page load.
    await page
      .getByRole('button', { name: /^Aktivität/ })
      .first()
      .click();
    const popoverRows = page.getByRole('dialog').locator('[data-activity-row]');
    await expect(popoverRows.filter({ hasText: AGENT_ROOT })).toContainText(
      `Gruß: ${ROW_GREETING}`
    );
    await shot(page, 'rows-german-activity-popover');
    expect(await page.evaluate(() => (window as { pluginSpecLoad?: boolean }).pluginSpecLoad)).toBe(
      true
    );
  }));

test('plugins.example.enabled: false previews every row by its body', ({ browser }) =>
  onBuild(browser, { example: { enabled: false } }, async (page, data) => {
    await signIn(page, data);
    await page.goto('/home/');
    await expectRows(page, 'rows-disabled', coreRows);
  }));

test('?plugins=off previews every row by its body', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    await page.goto(`${buildLoginPath(HOMESERVER)}?plugins=off`);
    await page.locator('input[name="usernameInput"]').fill(data.person.username);
    await page.locator('input[name="passwordInput"]').fill(data.person.password);
    await page.getByRole('button', { name: 'Login' }).click();
    await waitForLoggedInShell(page);
    // The setting holds for the page load, so the lists open without loading the page again.
    await navigateInPage(page, '/threads/');
    const rows = allThreadCards(page);
    await expect(rows.filter({ hasText: AGENT_ROOT })).toContainText(ROW_AGENT_BODY, {
      timeout: 60_000,
    });
    await expect(rows.filter({ hasText: CARD_BODY })).toHaveCount(1);
    await expect(rows.filter({ hasText: `Greeting: ${ROW_GREETING}` })).toHaveCount(0);
    await navigateInPage(page, '/activity/');
    const activityRows = page.locator('[data-activity-list="page"] [data-activity-row]');
    await expect(activityRows.filter({ hasText: AGENT_ROOT })).toContainText(ROW_AGENT_BODY, {
      timeout: 60_000,
    });
    await expect(activityRows.filter({ hasText: CARD_BODY })).toHaveCount(1);
    await shot(page, 'rows-plugins-off');
  }));

test("All Threads uses the plugin's German preview when the strings arrive", ({ browser }) =>
  onBuild(
    browser,
    {},
    async (page, data) => {
      await signIn(page, data);
      // The build's chunk of the plugin's German strings answers only once released.
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      await page.route('**/*.js', async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        if (body.includes(GERMAN_LABEL)) {
          held = true;
          await released;
        }
        await route.fulfill({ response, body });
      });
      await page.evaluate(() => localStorage.setItem('i18nextLng', 'de'));
      await page.goto('/threads/');
      const agentRow = allThreadCards(page).filter({ hasText: AGENT_ROOT });
      await expect(agentRow).toContainText(`Greeting: ${ROW_GREETING}`, { timeout: 60_000 });
      await expect.poll(() => held).toBe(true);

      release();
      await expect(agentRow).toContainText(`Gruß: ${ROW_GREETING}`);
      await shot(page, 'rows-german-late');
    },
    // Requests a service worker makes pass by the page's routes.
    { serviceWorkers: 'block' }
  ));

test('groups adjacent matches, but keeps singletons and reveals a linked member', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, agent } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Batch test');
    const inThread = threadRelation(rootId);
    const sendBatchReply = (body: string, batch?: string, sender: MatrixSender = agent) =>
      send(sender, body, { 'com.example.batch': batch, ...inThread });
    await sendBatchReply('Earlier message from the same sender');
    const head = await sendBatchReply('First entry', 'sample');
    const tail = await sendBatchReply('Second entry', 'sample');
    const boundary = await sendBatchReply('Ordinary message', undefined, person);
    const single = await sendBatchReply('Single entry', 'sample');
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));
    const anchor = row(page, head);
    await expect(anchor.locator('[data-example-batch-group] li')).toHaveText(
      ['First entry', 'Second entry'],
      { timeout: 60_000 }
    );
    await expect(row(page, tail)).toHaveCount(0);
    await expect(row(page, boundary)).toContainText('Ordinary message');
    await expect(row(page, single).locator('[data-example-batch-item]')).toHaveText('Single entry');
    await expect(page.locator('[data-example-batch-group]')).toHaveCount(1);
    await expect(anchor.locator('[data-message-sender-line]')).toHaveCount(0);
    await anchor.focus();
    await expect(anchor.locator('time')).toBeVisible();
    await anchor.blur();
    await anchor.hover();
    await expect(anchor.locator('time')).toBeVisible();
    await expect(anchor.locator('[data-message-toolbar]')).toHaveCount(0);
    await anchor.click({ button: 'right' });
    await anchor.press('Shift+F10');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await shot(page, 'plugin-group');

    const viewport = page.viewportSize()!;
    await anchor.blur();
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneBody = anchor.locator('[data-reading-body]');
    await expect(phoneBody).toBeVisible();
    await expect(phoneBody.locator('time')).toHaveCount(0);
    await anchor.focus();
    await expect(phoneBody.locator('time')).toBeVisible();
    await expect(anchor.locator('[data-message-toolbar]')).toHaveCount(0);
    await anchor.press('Shift+F10');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.setViewportSize(viewport);

    await navigateInPage(
      page,
      `/home/${encodeURIComponent(roomId)}/${encodeURIComponent(tail)}/?threadId=${encodeURIComponent(rootId)}`
    );
    await expect(row(page, tail).locator('[data-example-batch-item]')).toHaveText('Second entry');
    await expect(page.locator('[data-example-batch-group]')).toHaveCount(0);
  }));

test('scrubs to the anchor of a grouped human reply and reveals the reply on click', ({
  browser,
}) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, other } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Minimap batch test');
    const inThread = threadRelation(rootId);
    const reply = (body: string, batch?: string) =>
      send(other, body, { 'com.example.batch': batch, ...inThread });
    for (let i = 1; i <= 7; i += 1) {
      await reply(`Before ${i}.\nThe file is ready.\nReview is pending.`);
    }
    const head = await reply('First human batch entry', 'minimap');
    const tail = await reply('Second human batch entry', 'minimap');
    for (let i = 1; i <= 7; i += 1) {
      await reply(`After ${i}.\nThe file is ready.\nReview is pending.`);
    }
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));

    const rail = page.getByTestId('timeline-minimap').getByRole('slider');
    // The root, seven earlier replies, the two batch entries, and seven later replies.
    await expect(rail).toHaveAttribute('aria-valuemax', '16', { timeout: 60_000 });
    const box = (await rail.boundingBox())!;
    const x = box.x + box.width / 2;
    const stripeY = (index: number) => box.y + (index / 16) * box.height;
    const anchor = row(page, head);
    const anchorTop = () => anchor.evaluate((el) => el.getBoundingClientRect().top);

    await page.mouse.move(x, stripeY(12));
    await page.mouse.down();
    await page.mouse.move(x, stripeY(8));
    await expect(anchor).toBeInViewport();
    await expect(anchor.locator('[data-example-batch-group] li')).toHaveText([
      'First human batch entry',
      'Second human batch entry',
    ]);
    const top = await anchorTop();

    await page.mouse.move(x, stripeY(9));
    await expect(rail).toHaveAttribute('aria-valuetext', 'Second human batch entry');
    await page.mouse.up();
    expect(Math.abs((await anchorTop()) - top)).toBeLessThan(4);
    await expect(row(page, tail)).toHaveCount(0);

    await page.mouse.click(x, stripeY(9));
    await expect(row(page, tail).locator('[data-example-batch-item]')).toHaveText(
      'Second human batch entry'
    );
  }));

test('scrubs to the mounted tail row of a crashed group', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, other } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Minimap fallback test');
    const inThread = threadRelation(rootId);
    const reply = (body: string, batch?: string) =>
      send(other, body, { 'com.example.batch': batch, ...inThread });
    for (let i = 1; i <= 7; i += 1) {
      await reply(`Before ${i}.\nThe file is ready.\nReview is pending.`);
    }
    const head = await reply(`First fallback entry. ${'Review is pending. '.repeat(24)}`, 'crash');
    const tail = await reply('Second fallback entry', 'crash');
    for (let i = 1; i <= 7; i += 1) {
      await reply(`After ${i}.\nThe file is ready.\nReview is pending.`);
    }
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));

    const rail = page.getByTestId('timeline-minimap').getByRole('slider');
    await expect(rail).toHaveAttribute('aria-valuemax', '16', { timeout: 60_000 });
    const box = (await rail.boundingBox())!;
    const x = box.x + box.width / 2;
    const stripeY = (index: number) => box.y + (index / 16) * box.height;
    const fallback = row(page, tail);
    const centeredMember = () =>
      fallback.evaluate((tailRow, headId) => {
        const tile = tailRow.closest('[data-index]')!;
        const headRow = tile.querySelector(`[data-message-id="${CSS.escape(headId)}"]`);
        if (!headRow) return null;
        const scroll = tile.closest('[data-timeline-rows]')!.parentElement!.parentElement!;
        const box = scroll.getBoundingClientRect();
        const style = getComputedStyle(scroll);
        const top = box.top + Number.parseFloat(style.scrollPaddingTop || '0');
        const bottom = box.bottom - Number.parseFloat(style.scrollPaddingBottom || '0');
        const distance = (row: Element) => {
          const { top: start, bottom: end } = row.getBoundingClientRect();
          return Math.abs((start + end - top - bottom) / 2);
        };
        return distance(tailRow) < distance(headRow) ? 'tail' : 'head';
      }, head);

    await page.mouse.move(x, stripeY(12));
    await page.mouse.down();
    await page.mouse.move(x, stripeY(8));
    await expect(fallback.locator('[data-example-batch-item]')).toHaveText('Second fallback entry');
    // Both rows are mounted in the same virtual tile before targeting the tail.
    await expect.poll(centeredMember).toBe('head');

    await page.mouse.move(x, stripeY(9));
    await expect(rail).toHaveAttribute('aria-valuetext', 'Second fallback entry');
    await expect.poll(centeredMember).toBe('tail');
    await page.mouse.up();
  }));

const postThreadReceipt = (
  roomId: string,
  { accessToken }: MatrixSender,
  rootId: string,
  eventId: string
) =>
  matrixFetch(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
    { method: 'POST', accessToken, body: JSON.stringify({ thread_id: rootId }) }
  );

const isThreadReceipt = (request: Request, rootId: string, eventId: string) =>
  request.method() === 'POST' &&
  /\/receipt\/m\.read(?:\.private)?\//.test(request.url()) &&
  request.url().endsWith(`/${encodeURIComponent(eventId)}`) &&
  (request.postDataJSON() as { thread_id?: string } | null)?.thread_id === rootId;

const waitForThreadReceipt = (page: Page, rootId: string, eventId: string) =>
  page.waitForResponse((response) => isThreadReceipt(response.request(), rootId, eventId));

test('notifies and reads a finishing batch match away from the live end', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, agent } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Batch completion test');
    const inThread = threadRelation(rootId);
    const batch = { 'com.example.batch': 'sample' };
    await send(agent, 'Earlier batch entry', { ...inThread, ...batch });
    const replyId = await send(agent, 'Working on the batch', {
      ...inThread,
      ...batch,
      'io.mindroom.stream_status': 'streaming',
    });
    for (let i = 1; i <= 24; i += 1) {
      await send(person, `Entry ${i} uploaded.\nThe file is ready.\nReview is pending.`, inThread);
    }
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));
    await expect(page.getByRole('button', { name: /is replying above/ })).toBeVisible({
      timeout: 60_000,
    });
    const scroll = page.locator('[data-timeline-rows][data-thread-count]').locator('xpath=../..');
    await scroll.hover();
    await page.mouse.wheel(0, -200);
    const latest = page.getByRole('button', { name: 'Jump to Latest' });
    await expect(latest).toBeVisible();

    const finishId = await send(
      agent,
      '* Batch complete',
      finishingEdit(replyId, 'Batch complete', batch)
    );
    const notice = page.getByRole('button', { name: /finished · View/ });
    await expect(notice).toBeVisible();
    const receipt = waitForThreadReceipt(page, rootId, finishId);
    await page.mouse.wheel(0, -6000);
    await expect(row(page, replyId)).toBeInViewport();
    await expect(row(page, replyId).locator('[data-example-batch-item]')).toHaveText(
      'Batch complete'
    );
    await expect(notice).toHaveCount(0);
    await expect(latest).toBeVisible();
    expect((await receipt).ok()).toBe(true);
  }));

test('a visible finish waits for the readable trailing edge of a healthy batch', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, other, agent } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Batch receipt test');
    const inThread = threadRelation(rootId);
    const batch = { ...inThread, 'com.example.batch': 'sample' };
    const replyId = await send(agent, 'Review in progress', {
      ...inThread,
      'io.mindroom.stream_status': 'streaming',
    });
    const filler = async (label: string, sender: MatrixSender) => {
      for (let i = 1; i <= 16; i += 1) {
        await send(sender, `${label} ${i}.\nThe file is ready.\nReview is pending.`, inThread);
      }
    };
    await filler('Earlier entry', person);
    const head = await send(agent, 'Read batch entry', batch);
    await postThreadReceipt(roomId, person, rootId, head);
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));
    const anchor = row(page, head);
    await expect(anchor).toBeInViewport({ timeout: 60_000 });
    const timeline = page.locator('[data-timeline-rows][data-thread-count]');
    const scroll = timeline.locator('xpath=../..');
    await scroll.hover();
    await page.mouse.wheel(0, -6000);
    const latest = page.getByRole('button', { name: 'Jump to Latest' });
    await expect(latest).toBeVisible();
    await expect(row(page, replyId)).toBeInViewport();
    await expect(anchor).not.toBeInViewport();

    const requests: Request[] = [];
    page.on('request', (request) => requests.push(request));
    const tail = await send(agent, 'Unread batch entry', batch);
    const finishId = await send(
      agent,
      '* Review complete',
      finishingEdit(replyId, 'Review complete')
    );
    await expect(row(page, replyId)).toContainText('Review complete');
    // Keep the group away from the live end so only the visible-finish guard can read it.
    await filler('Later entry', other);
    await expect
      .poll(async () => Number(await timeline.getAttribute('data-thread-count')))
      .toBeGreaterThanOrEqual(36);
    await expect(anchor).not.toBeInViewport();
    expect(requests.some((request) => isThreadReceipt(request, rootId, finishId))).toBe(false);

    // Bring the card into the virtual window from above without scrolling it fully into view.
    await expect
      .poll(async () => {
        if (await anchor.count()) return true;
        await scroll.evaluate((el) => {
          el.scrollTop += 160;
        });
        return false;
      })
      .toBe(true);
    await expect(anchor.locator('[data-example-batch-group] li')).toHaveText([
      'Read batch entry',
      'Unread batch entry',
    ]);
    const placeCard = (showTrailingEdge: boolean) =>
      anchor.evaluate(async (el, showTrailingEdge) => {
        const scroller = el.closest('[data-timeline-rows]')!.parentElement!.parentElement!;
        const readableBottom =
          scroller.getBoundingClientRect().bottom -
          Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom || '0');
        const rect = el.getBoundingClientRect();
        scroller.scrollTop += showTrailingEdge
          ? rect.bottom - readableBottom + 12
          : rect.top + rect.height / 4 - readableBottom;
        // Let the scroll event reach the finish receipt guard before checking for a request.
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        const { top, bottom } = el.getBoundingClientRect();
        return { top, bottom, readableBottom };
      }, showTrailingEdge);
    const partial = await placeCard(false);
    expect(partial.top).toBeLessThan(partial.readableBottom);
    expect(partial.bottom).toBeGreaterThan(partial.readableBottom + 1);
    expect(requests.some((request) => isThreadReceipt(request, rootId, finishId))).toBe(false);

    const receipt = waitForThreadReceipt(page, rootId, finishId);
    const readable = await placeCard(true);
    expect(readable.bottom).toBeLessThanOrEqual(readable.readableBottom);
    await expect(anchor).toBeInViewport();
    await expect(row(page, tail)).toHaveCount(0);
    await expect(latest).toBeVisible();
    expect((await receipt).ok()).toBe(true);
  }));

test('a visible finish waits for the unread fallback row of a crashed batch', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { roomId, person, other, agent } = data;
    const send = sendTextIn(roomId);
    const rootId = await send(person, 'Batch fallback receipt test');
    const inThread = threadRelation(rootId);
    const batch = { ...inThread, 'com.example.batch': 'crash' };
    const filler = (i: number) =>
      send(other, `Entry ${i}.\nThe file is ready.\nReview is pending.`, inThread);
    for (let i = 1; i <= 16; i += 1) await filler(i);
    const replyId = await send(agent, 'Review in progress', {
      ...inThread,
      'io.mindroom.stream_status': 'streaming',
    });
    const head = await send(agent, 'Read batch entry', batch);
    await signIn(page, data);
    await page.goto(threadPath({ ...data, rootId }));
    await expect(row(page, head)).toBeInViewport({ timeout: 60_000 });
    await postThreadReceipt(roomId, person, rootId, head);
    const timeline = page.locator('[data-timeline-rows][data-thread-count]');
    const scroll = timeline.locator('xpath=../..');
    const latest = page.getByRole('button', { name: 'Jump to Latest' });
    await scroll.hover();
    await page.mouse.wheel(0, -6000);
    await expect(latest).toBeVisible();

    const tailBody = `Unread fallback entry. ${'The file is ready for review. '.repeat(20).trim()}`;
    const tail = await send(agent, tailBody, batch);
    await expect(timeline).toHaveAttribute('data-thread-count', '20');
    await scroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - 200;
    });
    const fallback = row(page, tail);
    await expect(fallback.locator('[data-example-batch-item]')).toHaveText(tailBody);
    const bounds = (position = false) =>
      fallback.evaluate(
        (el, { head, position }) => {
          const scroller = el.closest('[data-timeline-rows]')!.parentElement!.parentElement!;
          const headRow = scroller.querySelector(`[data-message-id="${CSS.escape(head)}"]`)!;
          const headTile = headRow.closest('[data-index]');
          const readableBottom =
            scroller.getBoundingClientRect().bottom -
            Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom || '0');
          if (position) {
            const midpoint =
              (headRow.getBoundingClientRect().top + el.getBoundingClientRect().top) / 2;
            scroller.scrollTop += midpoint - readableBottom;
          }
          return {
            sameTile: headTile !== null && headTile === el.closest('[data-index]'),
            headTop: headRow.getBoundingClientRect().top,
            fallbackTop: el.getBoundingClientRect().top,
            readableBottom,
          };
        },
        { head, position }
      );
    const expectSplit = async () => {
      const { sameTile, headTop, fallbackTop, readableBottom } = await bounds();
      expect(sameTile).toBe(true);
      expect(headTop).toBeLessThan(readableBottom);
      expect(fallbackTop).toBeGreaterThanOrEqual(readableBottom);
    };
    await bounds(true);
    await expectSplit();
    await expect(row(page, replyId)).toBeInViewport();
    await expect(latest).toBeVisible();

    const requests: Request[] = [];
    page.on('request', (request) => requests.push(request));
    const finishId = await send(
      agent,
      '* Review complete',
      finishingEdit(replyId, 'Review complete')
    );
    await expect(row(page, replyId)).toContainText('Review complete');
    // Later rows keep the fallback away from the live end without blocking the finish receipt.
    for (let i = 17; i <= 32; i += 1) await filler(i);
    await expect(timeline).toHaveAttribute('data-thread-count', '37');
    await expectSplit();
    expect(requests.some((request) => isThreadReceipt(request, rootId, finishId))).toBe(false);

    const receipt = waitForThreadReceipt(page, rootId, finishId);
    await fallback.scrollIntoViewIfNeeded();
    const { fallbackTop, readableBottom } = await bounds();
    expect(fallbackTop).toBeLessThan(readableBottom);
    await expect(latest).toBeVisible();
    expect((await receipt).ok()).toBe(true);
  }));

for (const location of ['room', 'thread', 'overview'] as const) {
  test(`Find shows native prose behind a decoration in the ${location}`, ({ browser }) =>
    onBuild(browser, {}, async (page, data) => {
      const send = sendTextIn(data.roomId);
      const isThread = location === 'thread';
      const passive = location === 'overview';
      const native = 'Native migration report';
      const query = 'migration';
      const replacement = 'Alternate reading guide';
      const root = isThread ? await send(data.person, 'Bird field notes') : undefined;
      const answer = await send(data.agent, native, {
        ...(root && threadRelation(root)),
        'com.example.reading_aid': replacement,
      });
      await seedSettings(page, { hideThreadFilterBar: false });
      await signIn(page, data);
      await seedRoomOverviewState({
        page,
        roomId: data.roomId,
        userId: data.person.userId,
        viewMode: passive ? 'threaded' : 'classic',
      });
      await page.goto(
        root ? threadPath({ ...data, rootId: root }) : `/home/${encodeURIComponent(data.roomId)}/`
      );
      const reply = row(page, answer);
      await expect(reply.getByText(replacement, { exact: true })).toBeVisible();
      await expect(reply.getByText(native, { exact: true })).toHaveCount(0);
      const scope = isThread ? page.getByTestId('thread-column') : page;
      await scope.locator('[data-editable-name="RoomInput"]').focus();
      await page.keyboard.press('ControlOrMeta+f');
      const bar = scope.getByRole('search', { name: 'Find in conversation' });
      const box = passive
        ? threadOverview(page).locator('[data-search-input]')
        : bar.getByRole('searchbox');
      await expect(box).toBeFocused();
      await box.fill(query);
      if (!passive) await expect(bar.getByText('1 of 1', { exact: true })).toBeVisible();
      await expect(reply.getByText(native, { exact: true })).toBeVisible();
      await expect(reply.getByText(replacement, { exact: true })).toHaveCount(0);
      await expect
        .poll(() =>
          reply.evaluate(
            (element, { key, text }) =>
              [...(CSS.highlights.get(key) ?? [])].some((range) => {
                if (
                  !(range instanceof Range) ||
                  !element.contains(range.startContainer) ||
                  range.toString() !== text
                )
                  return false;
                const rect = range.getBoundingClientRect();
                const hit = document.elementFromPoint(
                  rect.x + rect.width / 2,
                  rect.y + rect.height / 2
                );
                return rect.height > 0 && element.contains(hit);
              }),
            { key: passive ? 'mindroom-find' : 'mindroom-find-active', text: query }
          )
        )
        .toBe(true);
      if (!passive) {
        await box.fill(replacement);
        await expect(bar.getByText('No matches', { exact: true })).toBeVisible();
      }
      await page.keyboard.press('Escape');
      await expect(box).toHaveCount(0);
      await expect(reply.getByText(replacement, { exact: true })).toBeVisible();
      await expect(reply.getByText(native, { exact: true })).toHaveCount(0);
    }));
}

const readingNote = (page: Page) => page.getByRole('textbox', { name: 'Reading note' });
const activate = (control: Locator, phone: boolean) =>
  phone ? control.tap() : control.press('Enter');

const openNoteOverAnswer = async (page: Page, data: Seed, phone: boolean) => {
  const send = sendTextIn(data.roomId);
  const rootId = await send(data.person, 'Show a reading note.');
  const answer = await send(data.agent, 'The native timeline answer.', {
    ...threadRelation(rootId),
    'com.example.reading_aid': 'Alternate prose.',
  });
  await signIn(page, data);
  await page.goto(threadPath({ ...data, rootId }));
  const reply = row(page, answer);
  const edit = reply.getByRole('button', { name: 'Edit reading note' });
  const note = page.getByRole('dialog', { name: 'Edit reading note', includeHidden: true });
  await activate(edit, phone);
  await expect(note).toBeFocused();
  return { reply, edit, note };
};

const readingAidDevices = [
  { phone: false, device: 'desktop', layout: { viewport: { width: 1280, height: 800 } } },
  {
    phone: true,
    device: 'phone',
    layout: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  },
];

const saveReadingNoteWithKeyboard = async (
  page: Page,
  settings: Locator,
  viewport: { width: number; height: number }
) => {
  const save = page.getByRole('button', { name: 'Save note' });
  const html = page.locator('html');
  const pageScroll = () => page.evaluate(() => [window.scrollX, window.scrollY]);
  const before = await pageScroll();
  const height = 200;
  const pan = 224;
  const setKeyboard = (height: number, top: number, event: 'resize' | 'scroll') =>
    page.evaluate(([h, y, kind]) => window.__setKeyboardViewport!(h, y, kind), [
      height,
      top,
      event,
    ] as const);
  const hitInBand = (target: Locator, start: number, end: number, frames = 0) =>
    target.evaluate(
      async (element, [start, end, frames]) => {
        for (let frame = 0; frame <= frames; frame += 1) {
          if (frame > 0) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
          const { top, bottom, left, width, height } = element.getBoundingClientRect();
          const hit = element.contains(
            document.elementFromPoint(left + width / 2, top + height / 2)
          );
          if (top < start || bottom > end || !hit) return { top, bottom, hit };
        }
        return true;
      },
      [start, end, frames] as const
    );
  const revealInBand = (target: Locator, top: number) =>
    expect
      .poll(async () => {
        await target.evaluate((element) => element.scrollIntoView({ block: 'nearest' }));
        return hitInBand(target, top, top + height);
      })
      .toBe(true);

  const panToSave = async () => {
    await setKeyboard(height, 0, 'resize');
    await expect(html).toHaveCSS('--app-height', `${height}px`);
    await revealInBand(readingNote(page), 0);
    await expect(readingNote(page)).toBeFocused();
    // Let the resize observers finish revealing the focused input before deliberately revealing Save.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await revealInBand(save, 0);
    expect(await hitInBand(save, 0, height, 2)).toBe(true);
    await setKeyboard(height, pan, 'scroll');
    await expect(html).toHaveCSS('--app-viewport-offset-top', `${pan}px`);
    // Do not scroll or refocus between panning and probing the hit target.
    await expect.poll(() => hitInBand(save, pan, pan + height)).toBe(true);
  };

  await expect(save).toBeEnabled();
  await panToSave();
  await revealInBand(readingNote(page), pan);
  await expect(readingNote(page)).toBeFocused();
  expect(await pageScroll()).toEqual(before);

  await setKeyboard(viewport.height, 0, 'resize');
  await expect(html).toHaveCSS('--app-height', '');
  await expect.poll(() => hitInBand(settings, 0, viewport.height)).toBe(true);
  await expect(readingNote(page)).toBeFocused();

  // A native web view may shrink the layout viewport instead of only the visual viewport.
  await page.setViewportSize({ width: viewport.width, height });
  await setKeyboard(height, 0, 'resize');
  await expect(html).toHaveCSS('--app-height', '');
  await revealInBand(save, 0);
  await expect(readingNote(page)).toBeFocused();
  expect(await pageScroll()).toEqual(before);

  await page.setViewportSize(viewport);
  await panToSave();
  await expect(readingNote(page)).toBeFocused();
  expect(await pageScroll()).toEqual(before);
  const box = (await save.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await setKeyboard(viewport.height, 0, 'resize');
  await expect(html).toHaveCSS('--app-height', '');
  await expect(settings).toHaveCount(0);
  expect(await pageScroll()).toEqual(before);
};

test('the phone Members shortcut withdraws the reading note without remounting its row', ({
  browser,
}) =>
  onBuild(
    browser,
    {},
    async (page, data) => {
      const { reply, edit, note } = await openNoteOverAnswer(page, data, true);
      const phonePage = page.locator('[data-phone-page]');
      const sheet = page.getByTestId('phone-members-sheet');
      await note.getByRole('textbox').fill('Unsaved draft');
      expect(await note.evaluate((element) => element.closest('[data-phone-page]'))).toBeNull();
      const originalRow = await reply.elementHandle();

      await page.keyboard.press('Meta+Shift+M');
      await expect(sheet).toHaveAttribute('data-open');
      await expect(phonePage).toHaveAttribute('inert');
      await expect(note).toHaveCount(0);
      await expect(sheet).toBeFocused();
      await expect(reply).toContainText('The native timeline answer.');
      expect(await reply.evaluate((element, original) => element === original, originalRow)).toBe(
        true
      );

      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(phonePage.getByRole('heading', { name: 'Plugin room', level: 1 })).toBeFocused();
      await expect(edit).toBeVisible();
      await expect(note).toHaveCount(0);
      expect(await reply.evaluate((element, original) => element === original, originalRow)).toBe(
        true
      );
      await edit.tap();
      await expect(note.getByRole('textbox')).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(note).toHaveCount(0);

      const menu = page.locator('#phone-nav-menu-button');
      await menu.tap();
      await expect(page.locator('#phone-nav-drawer')).toHaveAttribute('data-open');
      await expect(phonePage).toHaveAttribute('inert');
      await expect(reply).toContainText('The native timeline answer.');
      await menu.tap();
      await expect(edit).toBeVisible();
    },
    devices['iPhone 13']
  ));

test('narrow Members modal withdraws an open reading note and keeps the native row', ({
  browser,
}) =>
  onBuild(
    browser,
    {},
    async (page, data) => {
      const { reply, edit, note } = await openNoteOverAnswer(page, data, false);
      const members = page.getByRole('dialog', { name: 'Members', exact: true });
      const original = await reply.elementHandle();
      await page.keyboard.press('ControlOrMeta+Shift+M');
      await expect(members).toBeVisible();
      await expect(members).toHaveAttribute('aria-modal', 'true');
      await expect(page.getByTestId('phone-members-sheet')).toHaveCount(0);
      await expect(note).toHaveCount(0);
      await expect
        .poll(() => members.evaluate((el) => el.contains(document.activeElement)))
        .toBe(true);
      await expect(reply).toContainText('The native timeline answer.');
      expect(await reply.evaluate((el, previous) => el === previous, original)).toBe(true);
      const heading = page.getByRole('heading', { name: 'Plugin room', level: 1 });
      const expectReturn = async () => {
        await expect(members).toHaveCount(0);
        await expect(heading).toBeFocused();
        await expect(edit).toBeVisible();
        await expect(note).toHaveCount(0);
        expect(await reply.evaluate((el, previous) => el === previous, original)).toBe(true);
      };
      await page.keyboard.press('Escape');
      await expectReturn();

      await edit.press('Enter');
      await note.getByRole('textbox').focus();
      await page.keyboard.press('ControlOrMeta+Shift+M');
      await members.getByRole('button', { name: 'Close', exact: true }).press('Enter');
      await expectReturn();
    },
    { viewport: { width: 800, height: 800 } }
  ));

test('an encrypted answer stays native until its finishing edit can be verified', ({ browser }) =>
  onBuild(browser, {}, async (page, data) => {
    const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
      HOMESERVER,
      '/account/whoami',
      { accessToken: data.agent.accessToken }
    );
    const roomId = await createRoom(HOMESERVER, data.person.accessToken, {
      name: 'Reading room',
      encrypted: true,
      invite: [data.agent.userId],
    });
    await joinRoom(HOMESERVER, data.agent.accessToken, roomId);
    const rootId = await sendTextIn(roomId)(data.person, 'Read the answer.');
    const client = createClient({ baseUrl: HOMESERVER, ...data.agent, deviceId });
    await client.initRustCrypto({ useIndexedDB: false });
    try {
      await page.addInitScript(() => {
        const release = new Promise<void>((resolve) =>
          window.addEventListener('release-revision-proof', () => resolve(), { once: true })
        );
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        crypto.subtle.digest = async (algorithm, data) => {
          if (
            data instanceof Uint8Array &&
            new TextDecoder().decode(data).startsWith('mindroom.e2ee.revision.v1\0')
          ) {
            performance.mark('revision-proof-start');
            await release;
          }
          return digest(algorithm, data);
        };
      });
      // Let the viewer publish its device keys before the sender starts tracking it.
      const deviceUpload = page.waitForResponse('**/keys/upload');
      await signIn(page, data);
      expect((await deviceUpload).ok()).toBe(true);
      await page.goto(threadPath({ ...data, roomId, rootId }));
      await client.startClient();
      await expect.poll(() => client.getRoom(roomId)?.getMyMembership()).toBe('join');
      const aid = { 'com.example.reading_aid': 'Alternate prose.' };
      const send = (body: string, nonce: number, content: Record<string, unknown>) => {
        const extra = {
          ...content,
          'io.mindroom.event_nonce': Buffer.alloc(32, nonce).toString('base64url'),
        };
        return client.sendMessage(roomId, { msgtype: MsgType.Text, body, ...extra });
      };
      const { event_id: answer } = await send('Draft answer.', 1, {
        ...threadRelation(rootId),
        ...aid,
        'io.mindroom.stream_status': 'streaming',
      });
      const reply = row(page, answer);
      const edit = reply.getByRole('button', { name: 'Edit reading note' });
      await expect(reply).toContainText('Draft answer.');
      await expect(edit).toHaveCount(0);
      await send('* Finished answer.', 2, finishingEdit(answer, 'Finished answer.', aid));
      await expect(reply).toContainText('Finished answer.');
      await page.waitForFunction(() => performance.getEntriesByName('revision-proof-start').length);
      await expect(edit).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new Event('release-revision-proof')));
      await expect(reply).toContainText('Alternate prose.');
      await expect(edit).toBeVisible();
    } finally {
      client.stopClient();
    }
  }));

test('the short account popout keeps controls reachable with or without a tall plugin', async ({
  browser,
}) => {
  for (const enabled of [false, true]) {
    await onBuild(
      browser,
      { example: { enabled } },
      async (page, data) => {
        await signIn(page, data);
        await page.goto(threadPath(data));
        const account = activeAccountButton(page);
        await account.click();
        const menu = page
          .getByRole('menu')
          .filter({ has: page.getByRole('menuitem', { name: 'Settings', exact: true }) });
        const note = readingNote(page);
        const growNoteForm = () =>
          note.evaluate((input) => {
            const form = input.closest('form')!;
            form.style.minBlockSize = '560px';
            form.querySelector('button')!.disabled = true;
          });
        await expect(note).toHaveCount(enabled ? 1 : 0);
        if (enabled) {
          await growNoteForm();
          await expect(page.getByRole('button', { name: 'Save note' })).toBeDisabled();
          await expect(menu.getByRole('textbox')).toHaveCount(0);
        }
        const hitTarget = (item: Locator, full = false) =>
          item.evaluate((element, requireFullHeight) => {
            const box = element.getBoundingClientRect();
            const at = (y: number) =>
              element.contains(document.elementFromPoint(box.x + box.width / 2, y));
            return (
              at(box.y + box.height / 2) &&
              (!requireFullHeight || (at(box.top + 1) && at(box.bottom - 1)))
            );
          }, full);
        for (const name of ['Add account', 'Log out'])
          await expect
            .poll(() => hitTarget(menu.getByRole('menuitem', { name, exact: true }), true))
            .toBe(true);

        const footer = menu.getByRole('menuitem', { name: 'Log out', exact: true });
        await footer.focus();
        const pageScroll = () => page.evaluate(() => [window.scrollX, window.scrollY]);
        const before = await pageScroll();
        await page.setViewportSize({ width: 427, height: 213 });
        await expect(footer).toBeFocused();
        await expect.poll(() => hitTarget(footer, true)).toBe(true);
        expect(await pageScroll()).toEqual(before);
        await page.evaluate(() => {
          const key = 'settings';
          const data = JSON.parse(localStorage.getItem(key) ?? '{}') as object;
          // Deliver the same settings update the app receives from another window.
          localStorage.setItem(key, JSON.stringify({ ...data, pageZoom: 150 }));
          window.dispatchEvent(new StorageEvent('storage', { key }));
        });
        await expect(page.locator('html')).toHaveCSS('font-size', '24px');
        await expect(footer).toBeFocused();
        await expect.poll(() => hitTarget(footer, true)).toBe(true);
        expect(await pageScroll()).toEqual(before);
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await account.focus();
        await page.keyboard.press('Enter');
        const settings = menu.getByRole('menuitem', { name: 'Settings', exact: true });
        await expect(settings).toBeFocused();
        if (enabled) await growNoteForm();
        await expect.poll(() => hitTarget(settings)).toBe(true);
        for (const name of ['Add account', 'Log out']) {
          await page.keyboard.press('ArrowDown');
          const item = menu.getByRole('menuitem', { name, exact: true });
          await expect(item).toBeFocused();
          await expect.poll(() => hitTarget(item)).toBe(true);
        }
        await page.keyboard.press('Home');
        await expect(settings).toBeFocused();
        await expect.poll(() => hitTarget(settings)).toBe(true);
        if (enabled) {
          await page.keyboard.press('Shift+Tab');
          await expect(note).toBeFocused();
          await expect.poll(() => hitTarget(note)).toBe(true);
          await expect(menu.getByRole('textbox')).toHaveCount(0);
        } else {
          await expect(note).toHaveCount(0);
        }
        const identity = page.getByText(data.person.userId, { exact: true });
        await identity.evaluate((item) => item.scrollIntoView({ block: 'nearest' }));
        await expect.poll(() => hitTarget(identity)).toBe(true);
        expect(await pageScroll()).toEqual(before);
      },
      { viewport: { width: 640, height: 280 } }
    );
  }
});

for (const { phone, device, layout } of readingAidDevices) {
  test(`the reading aid works from the ${device} account and timeline`, ({ browser }) =>
    onBuild(
      browser,
      {},
      async (page, data) => {
        if (phone) await standInVisualViewport(page.context());
        const send = sendTextIn(data.roomId);
        const root = await send(data.person, 'Tell me about migratory birds.');
        const inThread = threadRelation(root);
        const answer = await send(data.agent, 'Preparing the answer.', {
          ...inThread,
          msgtype: 'm.notice',
          'io.mindroom.stream_status': 'streaming',
        });
        await signIn(page, data);
        await page.goto(threadPath({ ...data, rootId: root }));
        const reply = row(page, answer);
        await expect(reply).toBeVisible();
        const prose = 'A long explanation about migration.';
        const url = 'https://example.org/field-guide';
        await send(
          data.agent,
          `* ${prose}`,
          finishingEdit(answer, prose, {
            'com.example.reading_aid': 'Birds migrate to find food.',
            format: 'org.matrix.custom.html',
            formatted_body: `<p>Reference: ${url}</p><p>${prose}</p>`,
          })
        );
        await expect(reply).toContainText(prose);
        await expect(reply).not.toContainText('Birds migrate to find food.');
        await expect(reply.locator(`a[href="${url}"]`)).toBeVisible();
        await expect(reply.getByText('Latest in loaded conversation')).toBeVisible();

        const account = activeAccountButton(page);
        await activate(account, phone);
        const menu = page
          .getByRole('menu')
          .filter({ has: page.getByRole('menuitem', { name: 'Settings', exact: true }) });
        const settings = menu.getByRole('menuitem', { name: 'Settings', exact: true });
        await expect(settings).toBeVisible();
        await expect(menu.getByRole('textbox')).toHaveCount(0);
        const identity = page.getByText(data.person.userId, { exact: true });
        await expect(identity).toBeVisible();
        const identityBox = (await identity.boundingBox())!;
        const noteBox = (await readingNote(page).boundingBox())!;
        const settingsBox = (await settings.boundingBox())!;
        expect(identityBox.y + identityBox.height).toBeLessThanOrEqual(noteBox.y);
        expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(settingsBox.y);
        if (phone) await readingNote(page).tap();
        else {
          await expect(settings).toBeFocused();
          await page.keyboard.press('End');
          await expect(menu.getByRole('menuitem', { name: 'Log out' })).toBeFocused();
          await page.keyboard.press('Home');
          await expect(settings).toBeFocused();
          await page.keyboard.press('Shift+Tab');
          await expect(page.getByRole('button', { name: 'Save note' })).toBeFocused();
          await page.keyboard.press('Shift+Tab');
          await expect(readingNote(page)).toBeFocused();
        }
        await readingNote(page).fill('Watch birds');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('Backspace');
        await expect(readingNote(page)).toHaveValue('Watch birs');
        if (phone) {
          await test.step('save with the keyboard from the top bar', async () => {
            await saveReadingNoteWithKeyboard(page, settings, layout.viewport);
          });
          await test.step('save with the keyboard from the drawer rail', async () => {
            const navigation = page.getByRole('button', { name: 'Navigation', exact: true });
            await navigation.tap();
            const rail = page
              .locator('#phone-nav-drawer')
              .getByRole('button', { name: activeAccountButtonNamePattern });
            await expect(rail).toBeInViewport({ ratio: 1 });
            await rail.tap();
            await expect(readingNote(page)).toHaveValue('Watch birs');
            await readingNote(page).tap();
            await readingNote(page).fill('Watch birds');
            await saveReadingNoteWithKeyboard(page, settings, layout.viewport);
            await expect(navigation).toHaveAttribute('aria-expanded', 'true');
            await navigation.tap();
          });
        } else await readingNote(page).press('Enter');
        await expect(menu).toHaveCount(0);
        if (!phone) await expect(account).toBeFocused();

        const edit = reply.getByRole('button', { name: 'Edit reading note' });
        await activate(edit, phone);
        const dialog = page.getByRole('dialog', { name: 'Edit reading note' });
        await expect(dialog).toBeVisible();
        await expect(readingNote(page)).toHaveValue(phone ? 'Watch birds' : 'Watch birs');
        if (!phone) {
          await expect(dialog).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(readingNote(page)).toBeFocused();
        }
        await readingNote(page).fill('Watch sparrows');
        await page.getByRole('button', { name: 'Save note' }).click();
        await expect(dialog).toHaveCount(0);
        await expect(edit).toBeFocused();
        const pollType = 'm.poll.start';
        const poll = buildPollStartContent(
          {
            question: 'Which birds should we watch?',
            answers: [
              { id: 'sparrows', text: 'Sparrows' },
              { id: 'terns', text: 'Terns' },
            ],
            kind: 'disclosed',
            maxSelections: 1,
          },
          pollType
        );
        await matrixFetch(
          HOMESERVER,
          `/rooms/${encodeURIComponent(data.roomId)}/send/${pollType}/reading-aid-${answer}`,
          {
            method: 'PUT',
            accessToken: data.person.accessToken,
            body: JSON.stringify({ ...poll, ...inThread }),
          }
        );
        await expect(reply.getByText('A later message is loaded')).toBeVisible();

        const submission = { id: 'reading-guide', version: 2, total: 2 };
        const file = await send(data.agent, 'guide.pdf', {
          ...inThread,
          [SUBMISSION_CONTENT_KEY]: { ...submission, index: 0, more: true, role: 'attachment' },
          msgtype: 'm.file',
          url: 'mxc://example.org/guide',
          info: { mimetype: 'application/pdf', size: 128 },
        });
        const caption = await send(data.agent, 'Read the attached guide.', {
          ...inThread,
          [SUBMISSION_CONTENT_KEY]: { ...submission, index: 1, more: false, role: 'caption' },
          'com.example.reading_aid': 'A field guide for returning birds.',
        });
        const grouped = row(page, file);
        await expect(grouped.getByText('A field guide for returning birds.')).toBeVisible();
        await expect(row(page, caption)).toHaveCount(0);
        await expect(grouped.getByRole('button', { name: 'Download guide.pdf' })).toBeVisible();
      },
      layout
    ));

  test(`disabling the reading aid leaves native account and timeline rendering on ${device}`, ({
    browser,
  }) =>
    onBuild(
      browser,
      { example: { enabled: false } },
      async (page, data) => {
        const send = sendTextIn(data.roomId);
        const root = await send(data.person, 'Show the native answer.');
        const answer = await send(data.agent, 'The native answer.', {
          ...threadRelation(root),
          'com.example.reading_aid': 'Alternate answer.',
        });
        await signIn(page, data);
        await page.goto(threadPath({ ...data, rootId: root }));
        await expect(row(page, answer)).toContainText('The native answer.');
        await expect(
          row(page, answer).getByRole('button', { name: 'Edit reading note' })
        ).toHaveCount(0);
        const account = activeAccountButton(page);
        await activate(account, phone);
        const settings = page.getByRole('menuitem', { name: 'Settings', exact: true });
        await expect(settings).toBeVisible();
        if (!phone) await expect(settings).toBeFocused();
        await expect(readingNote(page)).toHaveCount(0);
      },
      layout
    ));
}

const badgeAvatarInk: Rgba = [240, 0, 160, 1];

async function setBadgeTestAvatar({ userId, accessToken }: DisposableUser) {
  const upload = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=avatar.png`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'image/png' },
    body: new Uint8Array(png(1, 1, badgeAvatarInk[0])),
  });
  expect(upload.ok).toBe(true);
  const { content_uri } = (await upload.json()) as { content_uri: string };
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/avatar_url`, {
    method: 'PUT',
    accessToken,
    body: JSON.stringify({ avatar_url: content_uri }),
  });
}

async function checkAccountAvatar(surface: Locator, enabled: boolean) {
  const picture = surface.locator('img');
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  const { x, y, width, height } = (await picture.boundingBox())!;
  const page = surface.page();
  const decoration = surface.locator('[aria-hidden="true"][inert]');
  await expect(decoration).toHaveCount(enabled ? 1 : 0);
  const points = [
    { x: x + width / 2, y: y + height / 2 },
    { x: x + 1, y: y + 1 },
  ];
  if (enabled) {
    const icon = decoration.locator('svg');
    await expect(icon).toBeVisible();
    await expect(decoration).toHaveCSS('pointer-events', 'none');
    const face = (await decoration.boundingBox())!;
    const glyph = (await icon.boundingBox())!;
    expect.soft(face.y + face.height, 'badge clears the avatar bottom').toBeGreaterThan(y + height);
    expect.soft(face.x + face.width, 'badge clears the avatar end').toBeGreaterThan(x + width);
    // Sample the visible face near its bottom and the upper strokes of the bookmark.
    points.push({ x: face.x + face.width / 2, y: face.y + face.height - 2 });
    for (const inline of [0.3, 0.5, 0.7]) {
      for (const block of [0.22, 0.32, 0.42]) {
        points.push({ x: glyph.x + inline * glyph.width, y: glyph.y + block * glyph.height });
      }
    }
  }
  const [center, corner, face, ...glyph] = await sampleScreenshot(page, points);
  expect(pixelDifference(center!, badgeAvatarInk), 'avatar artwork is still visible').toBeLessThan(
    5
  );
  expect(
    pixelDifference(corner!, badgeAvatarInk),
    'avatar artwork is still rounded'
  ).toBeGreaterThan(50);
  if (face) {
    expect
      .soft(pixelDifference(face, badgeAvatarInk), 'a backing separates the mark from artwork')
      .toBeGreaterThan(50);
    expect
      .soft(
        Math.max(...glyph.map((ink) => contrastRatio(ink, face))),
        'bookmark against its backing'
      )
      .toBeGreaterThanOrEqual(3);
  }
  return { width, height };
}

for (const { phone, device, layout } of readingAidDevices) {
  test(`reading aid avatar badges stay legible on ${device}`, async ({ browser }) => {
    await setBadgeTestAvatar(seeded!.person);
    const check = (enabled: boolean) =>
      onBuild(
        browser,
        { example: { enabled } },
        async (page, data) => {
          await signIn(page, data);
          await page.goto(threadPath(data));
          const checkScheme = (colorScheme: 'light' | 'dark') =>
            test.step(`${colorScheme} with the reading aid ${enabled ? 'on' : 'off'}`, async () => {
              await page.emulateMedia({ colorScheme });
              await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
              const account = activeAccountButton(page);
              const trigger = await checkAccountAvatar(account, enabled);
              await activate(account, phone);
              const id = page.getByText(data.person.userId, { exact: true });
              const identity = await checkAccountAvatar(id.locator('..'), enabled);
              await expect(readingNote(page)).toHaveCount(enabled ? 1 : 0);
              await page.keyboard.press('Escape');
              await expect(id).toHaveCount(0);
              if (!phone) return { trigger, identity };
              const navigation = page.getByRole('button', { name: 'Navigation', exact: true });
              await navigation.tap();
              const rail = page
                .locator('#phone-nav-drawer')
                .getByRole('button', { name: activeAccountButtonNamePattern });
              await expect(navigation).toHaveAttribute('aria-expanded', 'true');
              await expect(rail).toBeInViewport({ ratio: 1 });
              const drawer = await checkAccountAvatar(rail, enabled);
              await navigation.tap();
              return { trigger, identity, drawer };
            });
          return [await checkScheme('light'), await checkScheme('dark')];
        },
        { ...layout, reducedMotion: 'reduce' }
      );
    expect(await check(true)).toEqual(await check(false));
  });
}
