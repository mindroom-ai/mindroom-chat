import { mkdirSync } from 'node:fs';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import { routeFaviconPreviews } from '../helpers/faviconRoutes';
import { seedSettings } from '../helpers/designChoices';
import { loginWithPassword } from '../helpers/auth';
import {
  createDefaultThreadFilterState,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  type MatrixSession,
  joinRoom,
} from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { leaveCompactView } from '../helpers/roomViewSwitch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// Links in messages against the slot's homeserver, in Chromium (desktop) and WebKit (phone):
// - Site icons. Only the homeserver receives the canonical icon URL, and never for encrypted rooms.
// - Destinations. Bidirectional control characters in a link's text are removed, every link
//   names its real address on hover (title), and a link whose text reads as an address on another
//   host asks before it opens.
// Set LINK_PRIVACY_SHOTS=<directory> to save the confirmation on each engine.
const PASSWORD = 'link-privacy-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.LINK_PRIVACY_SHOTS;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;

const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

const register = (name: string): Promise<MatrixSession & { username: string }> =>
  registerDisposableUser(`lp_${name}_${RUN}`, PASSWORD);

const createRoom = async (
  owner: MatrixSession,
  name: string,
  { encrypted, invite }: { encrypted: boolean; invite?: string }
): Promise<string> => {
  const { room_id: roomId } = await matrixFetch<{ room_id: string }>(HOMESERVER, '/createRoom', {
    method: 'POST',
    accessToken: owner.accessToken,
    body: JSON.stringify({
      name,
      preset: 'private_chat',
      invite: invite ? [invite] : [],
      initial_state: encrypted
        ? [
            {
              type: 'm.room.encryption',
              state_key: '',
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            },
          ]
        : [],
    }),
  });
  return roomId;
};

const sendLink = (writer: MatrixSession, roomId: string, label: string, html: string) =>
  sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: `${label}: ${html.replace(/<[^>]+>/g, '')}`,
    format: 'org.matrix.custom.html',
    formatted_body: `${label}: ${html}`,
  });

/** Serves config.json with `linkFavicons` set as given, or left out with `undefined`. */
const routeConfig = async (context: BrowserContext, linkFavicons: boolean | undefined) => {
  await context.unroute('**/config.json');
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { messageRendering?: Record<string, unknown> };
    const messageRendering = { ...config.messageRendering };
    if (linkFavicons === undefined) delete messageRendering.linkFavicons;
    else messageRendering.linkFavicons = linkFavicons;
    await route.fulfill({ json: { ...config, messageRendering } });
  });
};

const isExternalHttp = (href: string) => {
  const { hostname, protocol } = new URL(href);
  return (
    (protocol === 'http:' || protocol === 'https:') &&
    !['127.0.0.1', '[::1]', 'localhost', 'matrix.localhost'].includes(hostname)
  );
};

/** Observe browser requests to external destinations without visiting those sites. */
const openContext = async (browser: Browser, options: BrowserContextOptions, baseURL?: string) => {
  // WebKit does not route the requests the service worker makes, config.json among them.
  const context = await browser.newContext({ ...options, baseURL, serviceWorkers: 'block' });
  const external: string[] = [];
  context.on('request', (request) => {
    if (isExternalHttp(request.url())) external.push(request.url());
  });
  await context.route('**/*', (route) =>
    isExternalHttp(route.request().url()) ? route.abort() : route.fallback()
  );
  for (const site of [
    'https://example.org/**',
    'https://example.net/**',
    'https://evil.example/**',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await context.route(site, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Linked page</title>' })
    );
  }
  const page = await context.newPage();
  return { context, page, external };
};

/** Opens the room in Classic, where each message is its own row. */
const openRoom = async (page: Page, roomId: string, userId: string) => {
  await seedRoomOverviewState({
    page,
    roomId,
    userId,
    viewMode: 'classic',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await leaveCompactView(page);
};

const linkIn = (page: Page, label: string) =>
  page
    .locator('[data-message-id]')
    .filter({ hasText: `${label}:` })
    .last()
    .locator('a[data-checked-message-link]');

/** Icons default on for allowed links, and stay off in encrypted rooms. */
const checkIcons = async (
  browser: Browser,
  options: BrowserContextOptions,
  engine: string,
  baseURL?: string
) => {
  const reader = await register(`icon_reader_${engine}`);
  const writer = await register(`icon_writer_${engine}`);
  const plainRoom = await createRoom(writer, 'Link Desk', {
    encrypted: false,
    invite: reader.userId,
  });
  await joinRoom(HOMESERVER, reader.accessToken, plainRoom);
  const plainUrl = 'https://example.org/plain?private=1#section';
  const links = [
    { label: 'Plain', text: 'plain-link', url: plainUrl },
    { label: 'Another', text: 'another-link', url: 'https://example.org/another' },
    { label: 'Elsewhere', text: 'elsewhere-link', url: 'https://example.net/somewhere' },
  ];
  for (const { label, text, url } of links) {
    // eslint-disable-next-line no-await-in-loop
    await sendLink(writer, plainRoom, label, `<a href="${url}">${text}</a>`);
  }
  const secretRoom = await createRoom(reader, 'Harbor Survey', { encrypted: true });

  const { context, page, external } = await openContext(browser, options, baseURL);
  try {
    const { previews, downloads } = await routeFaviconPreviews(context, HOMESERVER, 'png');
    await routeConfig(context, undefined);
    await seedSettings(page, { mediaAutoLoad: true, urlPreview: true, encUrlPreview: true });
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await openRoom(page, plainRoom, reader.userId);
    const plain = linkIn(page, 'Plain');
    const plainCard = page.getByRole('link', { name: 'Link preview: /plain', exact: true });
    const icons = () => previews.filter((url) => url.endsWith('/favicon.ico')).sort();
    // No click, scroll or reload between first positioning and observing all three icons.
    await Promise.all(
      links.map(async ({ label, text }) => {
        const link = linkIn(page, label);
        await expect(link).toHaveText(text, { timeout: 30_000 });
        await expect(link.locator('img'), `${engine}: local icon on first open`).toHaveAttribute(
          'src',
          /^blob:/,
          { timeout: 30_000 }
        );
      })
    );
    expect(downloads).toHaveLength(2);
    expect(icons()).toEqual(['https://example.net/favicon.ico', 'https://example.org/favicon.ico']);
    await expect(plainCard).toBeVisible();
    await expect(plainCard).toHaveAttribute('href', plainUrl);
    await expect.poll(() => previews).toContain('https://example.org/plain?private=1');

    // Fresh config disables icons even when the startup cache still says they are on.
    await routeConfig(context, false);
    previews.length = 0;
    await page.reload();
    await expect(plain).toHaveText('plain-link', { timeout: 30_000 });
    await expect(plainCard).toBeVisible();
    await expect(plainCard).toHaveAttribute('href', plainUrl);
    await expect.poll(() => previews).toContain('https://example.org/plain?private=1');
    await expect(plain.locator('img')).toHaveCount(0);
    expect(icons()).toEqual([]);

    // Return to the enabled default before exercising the encrypted preview opt-in.
    await routeConfig(context, undefined);
    await page.reload();
    await expect(plain.locator('img')).toHaveCount(1);
    await openRoom(page, secretRoom, reader.userId);
    await page.locator('[data-editable-name="RoomInput"]').click();
    const sealedUrl = 'https://www.iana.org/sealed';
    await page.keyboard.type(`Sealed: ${sealedUrl}`);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const sealed = linkIn(page, 'Sealed');
    await expect(sealed).toHaveText(sealedUrl, { timeout: 30_000 });
    await expect(
      page.getByRole('link', { name: 'Link preview: /sealed', exact: true })
    ).toBeVisible();
    await expect.poll(() => previews).toContain(sealedUrl);
    await expect(sealed.locator('img'), `${engine}: no icon in an encrypted room`).toHaveCount(0);
    expect(icons()).not.toContain('https://www.iana.org/favicon.ico');
    expect(external, `${engine}: no external requests for cards or icons`).toEqual([]);
  } finally {
    await context.close();
  }
};

/** Real destinations: hover titles, bidi controls removed, a check before a misleading link. */
const checkDestinations = async (
  browser: Browser,
  options: BrowserContextOptions,
  engine: string,
  baseURL?: string
) => {
  const reader = await register(`dest_reader_${engine}`);
  const writer = await register(`dest_writer_${engine}`);
  const roomId = await createRoom(writer, 'Link Review', {
    encrypted: false,
    invite: reader.userId,
  });
  await joinRoom(HOMESERVER, reader.accessToken, roomId);
  await sendLink(
    writer,
    roomId,
    'Reversed',
    '<a href="https://evil.example/">https://\u202Egro.elpmaxe\u202C</a>'
  );
  await sendLink(
    writer,
    roomId,
    'Claimed',
    '<a href="https://evil.example/login">https://example.org/login</a>'
  );
  await sendLink(writer, roomId, 'Honest', '<a href="https://example.org/docs">the docs</a>');
  await sendLink(
    writer,
    roomId,
    'Same',
    '<a href="https://example.org/same">https://example.org/same</a>'
  );

  const { context, page, external } = await openContext(browser, options, baseURL);
  await routeFaviconPreviews(context, HOMESERVER, 'png');
  const press = options.hasTouch
    ? (locator: ReturnType<typeof linkIn>) => locator.tap()
    : (locator: ReturnType<typeof linkIn>) => locator.click();
  try {
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await openRoom(page, roomId, reader.userId);
    const reversed = linkIn(page, 'Reversed');
    await expect(reversed).toBeVisible({ timeout: 30_000 });

    // Every link names its real address, and no text keeps a direction override.
    for (const [label, href] of [
      ['Reversed', 'https://evil.example/'],
      ['Claimed', 'https://evil.example/login'],
      ['Honest', 'https://example.org/docs'],
      ['Same', 'https://example.org/same'],
    ] as const) {
      const link = linkIn(page, label);
      await expect(link, `${engine}: ${label} names its address`).toHaveAttribute('title', href);
      expect(
        BIDI.test((await link.textContent()) ?? ''),
        `${engine}: ${label} has no bidi controls`
      ).toBe(false);
    }
    await expect(reversed).toHaveText('https://gro.elpmaxe');

    const pages: string[] = [];
    context.on('page', (opened) => pages.push(opened.url()));
    const dialog = page.getByRole('dialog', { name: 'Open this link?' });

    // A link whose text names another host asks first, showing where it really goes.
    for (const [label, href] of [
      ['Reversed', 'https://evil.example/'],
      ['Claimed', 'https://evil.example/login'],
    ] as const) {
      await press(linkIn(page, label));
      await expect(dialog, `${engine}: ${label} asks before opening`).toBeVisible();
      await expect(dialog.getByText(href, { exact: true })).toBeVisible();
      if (SHOTS && label === 'Claimed') {
        mkdirSync(SHOTS, { recursive: true });
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.screenshot({ path: `${SHOTS}/link-confirm-${engine}-${scheme}.png` });
        }
        await page.emulateMedia({ colorScheme: null });
      }
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await page.waitForTimeout(500);
      expect(pages, `${engine}: ${label} did not open after Cancel`).toEqual([]);
    }

    // Every other way a mouse opens a link asks the same (live-test pass 2, P2-lane9-F001): a
    // middle click, a click with a new-tab modifier, the browser's own link menu, which offers to
    // open the link, and dragging the link to the tab bar.
    if (!options.hasTouch) {
      const claimed = linkIn(page, 'Claimed');
      const asks = async (how: string, act: () => Promise<unknown>) => {
        await act();
        await expect(dialog, `${engine}: ${how} asks before opening`).toBeVisible();
        await expect(dialog.getByText('https://evil.example/login', { exact: true })).toBeVisible();
        if (SHOTS) {
          mkdirSync(SHOTS, { recursive: true });
          const name = how.replace(/^a /, '').replace(/\W+/g, '-');
          await page.screenshot({ path: `${SHOTS}/link-confirm-${name}-${engine}.png` });
        }
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await page.waitForTimeout(500);
        expect(pages, `${engine}: ${how} opened nothing`).toEqual([]);
      };
      await asks('a middle click', () => claimed.click({ button: 'middle' }));
      await asks('a modifier click', () => claimed.click({ modifiers: ['ControlOrMeta'] }));
      await asks('a right click', () => claimed.click({ button: 'right' }));
      const dragged = await claimed.evaluate((link) => {
        const drag = new DragEvent('dragstart', { bubbles: true, cancelable: true });
        link.dispatchEvent(drag);
        return !drag.defaultPrevented;
      });
      expect(dragged, `${engine}: a misleading link cannot be dragged out`).toBe(false);
      const honestDrag = await linkIn(page, 'Honest').evaluate((link) => {
        const drag = new DragEvent('dragstart', { bubbles: true, cancelable: true });
        link.dispatchEvent(drag);
        return !drag.defaultPrevented;
      });
      expect(honestDrag, `${engine}: an honest link drags as usual`).toBe(true);
    }

    // Opening anyway goes to the real address.
    await press(linkIn(page, 'Claimed'));
    const opened = context.waitForEvent('page');
    await dialog.getByRole('button', { name: 'Open link', exact: true }).click();
    const target = await opened;
    await expect.poll(() => target.url()).toBe('https://evil.example/login');
    await target.close();

    // Text that does not read as another address opens at once.
    for (const [label, href] of [
      ['Honest', 'https://example.org/docs'],
      ['Same', 'https://example.org/same'],
    ] as const) {
      const next = context.waitForEvent('page');
      await press(linkIn(page, label));
      const direct = await next;
      await expect.poll(() => direct.url()).toBe(href);
      await expect(dialog).toHaveCount(0);
      await direct.close();
    }
    expect(external).toEqual([
      'https://evil.example/login',
      'https://example.org/docs',
      'https://example.org/same',
    ]);
  } finally {
    await context.close();
  }
};

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(240_000);
});

test('link icons use only authenticated homeserver media, never in encrypted rooms (Chromium)', async ({
  browser,
  baseURL,
}) => {
  await checkIcons(browser, DESKTOP, 'chromium', baseURL);
});

test('link icons appear on the first room open on a phone (Chromium)', async ({
  browser,
  baseURL,
}) => {
  await checkIcons(browser, PHONE, 'chromium_phone', baseURL);
});

test('link icons use only authenticated homeserver media, never in encrypted rooms (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  const webkit = await launchWebKit();
  try {
    await checkIcons(webkit, PHONE, 'webkit', baseURL);
  } finally {
    await webkit.close();
  }
});

test('links show their real destination and ask before a misleading one opens (Chromium)', async ({
  browser,
  baseURL,
}) => {
  await checkDestinations(browser, DESKTOP, 'chromium', baseURL);
});

test('links show their real destination and ask before a misleading one opens (WebKit desktop)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  const webkit = await launchWebKit();
  try {
    await checkDestinations(webkit, DESKTOP, 'webkit_desk', baseURL);
  } finally {
    await webkit.close();
  }
});

test('links show their real destination and ask before a misleading one opens (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  const webkit = await launchWebKit();
  try {
    await checkDestinations(webkit, PHONE, 'webkit', baseURL);
  } finally {
    await webkit.close();
  }
});
