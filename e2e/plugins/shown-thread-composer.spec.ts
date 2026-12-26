import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch, sendRoomMessage, sendStateEvent } from '../helpers/matrix';
import { serveBuild } from '../helpers/staticBuildServer';
import { deferred } from '../helpers/threadHistory';

const PLUGIN = resolve('src/app/plugins/__fixtures__/example-plugin');
const PANEL_LINK = 'https://example.org/panel-items/composer-example';
const DRAFT = 'Check the garden plan first.';
const NOTES = [
  'Review notes for @room and @mindroom_wren:example.org',
  '',
  '```diff',
  '+ Add a moss garden',
  '```',
];

test('a plugin appends to the main thread draft without sending and loses access when it becomes read-only', async ({
  browser,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(10 * 60_000);
  const build = testInfo.outputPath('plugin-build');
  const result = spawnSync('npx', ['vite', 'build', '--outDir', build, '--emptyOutDir'], {
    env: { ...process.env, MINDROOM_CLIENT_PLUGINS: PLUGIN },
    encoding: 'utf8',
    timeout: 8 * 60_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `The example plugin build failed:\n${(result.stderr || result.stdout).slice(-3000)}`
    );
  }

  const user = await registerDisposableUser(
    `composer_gardener_${Date.now().toString(36)}`,
    'example-composer-garden-password'
  );
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Moss garden reviews' });
  const root = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Plan a moss garden',
  });
  await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
    msgtype: 'm.text',
    body: PANEL_LINK,
    'm.relates_to': { rel_type: 'm.thread', event_id: root },
  });
  const access = { accessToken: user.accessToken };
  const server = await serveBuild(build);
  const context = await browser.newContext({
    baseURL: server.origin,
    viewport: { width: 1600, height: 1000 },
  });
  const page = await context.newPage();
  try {
    await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
    const roomPath = `/home/${encodeURIComponent(roomId)}`;
    await page.goto(`${roomPath}?threadId=${encodeURIComponent(root)}`);
    const column = page.getByTestId('thread-column');
    const composer = column.locator('[data-editable-name="RoomInput"]');
    const paragraphs = composer.locator(':scope > [data-slate-node="element"]');
    const panel = page.getByRole('region', { name: 'Example panel', exact: true });
    await expect(composer).toBeVisible({ timeout: 60_000 });
    await composer.fill(DRAFT);
    await column.getByRole('link', { name: PANEL_LINK, exact: true }).click();
    const append = panel.getByRole('button', { name: 'Append review notes' });
    await expect(append).toBeVisible();
    await append.focus();
    await page.keyboard.down('Enter');
    try {
      await expect(panel.getByRole('status')).toHaveText('Notes added to the draft');
      await expect(composer).toBeFocused();
      await page.keyboard.down('Enter');
    } finally {
      await page.keyboard.up('Enter');
    }
    await expect(paragraphs).toHaveText([DRAFT, ...NOTES]);
    await expect
      .poll(() =>
        composer.evaluate((el) => {
          const selection = el.ownerDocument.getSelection();
          const last = el.lastElementChild?.querySelector('[data-slate-string]')?.firstChild;
          return (
            selection?.isCollapsed &&
            selection.anchorNode === last &&
            selection.anchorOffset === last?.textContent?.length
          );
        })
      )
      .toBe(true);

    const messages = async () => {
      const { chunk } = await matrixFetch<{
        chunk: { type: string; content: Record<string, unknown> }[];
      }>(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`, access);
      return chunk.filter(({ type }) => type === 'm.room.message').map(({ content }) => content);
    };
    expect(await messages()).toHaveLength(2);
    // The local echo owns the earlier text even while its request is still pending.
    const submitted = deferred<void>();
    const release = deferred<void>();
    await page.route(
      '**/send/m.room.message/**',
      async (route) => {
        submitted.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 }
    );
    try {
      await column.getByRole('button', { name: 'Send message', exact: true }).click();
      await submitted.promise;
      await expect(composer.locator('[data-slate-string]')).toHaveCount(0);
      await append.click();
      await expect(panel.getByRole('status')).toHaveText('Notes added to the draft');
      await expect(paragraphs).toHaveText(NOTES);
    } finally {
      release.resolve();
    }
    const body = [DRAFT, ...NOTES].join('\n');
    await expect.poll(messages).toEqual([
      expect.objectContaining({
        body,
        'm.mentions': {},
        'm.relates_to': expect.objectContaining({ rel_type: 'm.thread', event_id: root }),
      }),
      expect.objectContaining({ body: PANEL_LINK }),
      expect.objectContaining({ body: 'Plan a moss garden' }),
    ]);

    await expect(paragraphs).toHaveText(NOTES);

    await panel.getByRole('button', { name: 'Hold draft callback' }).click();
    await expect(panel.getByRole('status')).toHaveCount(0);
    // Tombstone the room without navigating away, so the plugin still holds the old command.
    const replacement = await createRoom(HOMESERVER, user.accessToken, { name: 'New moss garden' });
    await sendStateEvent(HOMESERVER, user.accessToken, roomId, 'm.room.tombstone', '', {
      body: 'Moved the garden review',
      replacement_room: replacement,
    });
    await expect(panel.getByText('No main thread composer')).toBeVisible({ timeout: 30_000 });
    await expect(append).toHaveCount(0);
    await expect(page.locator('[data-example-plugin-thread]')).toHaveText(`Thread: ${root}`);
    await panel.getByRole('button', { name: 'Try held draft callback' }).click();
    await expect(panel.getByRole('status')).toHaveText('Draft append refused');
    expect(await messages()).toHaveLength(3);
    // The retained thread draft must not have changed while no composer was mounted.
    const stored = await page.evaluate(
      ({ userId, roomId, root }) =>
        localStorage.getItem(`roomInputDraft:${JSON.stringify([userId, roomId, root])}`),
      { userId: user.userId, roomId, root }
    );
    expect(stored).toBe(
      JSON.stringify(NOTES.map((text) => ({ type: 'paragraph', children: [{ text }] })))
    );
  } finally {
    await context.close();
    await server.close();
  }
});
