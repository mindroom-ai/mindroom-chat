import { openComposerMenu } from '../helpers/attachFiles';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { createPrivateRoom, loginToMatrix, matrixFetch, sendRoomMessage } from '../helpers/matrix';

const REPLY = 'The tooltip names this button.';

const openRoute = (page: Page, url: string) =>
  page.evaluate((path) => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);

// Point at a button as a mouse would, without Playwright scrolling it into view.
const pointAt = async (page: Page, button: Locator) => {
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};

// Icon-only buttons name themselves in a folds tooltip, as the room header's do,
// and screen readers get the same name.
test('icon buttons in the composer and the message toolbar show their names', async ({ page }) => {
  test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: 'Tooltips',
  });
  try {
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Which buttons explain themselves?',
    });
    await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: REPLY,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });

    await loginWithPassword(page, { homeserver, ...credentials });
    await openRoute(
      page,
      `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`
    );
    const reply = page.getByText(REPLY, { exact: true });
    await expect(reply).toBeVisible();
    const tooltip = page.getByRole('tooltip');

    const footer = page.locator('[data-room-footer]');
    const voiceLabel = 'Record voice message';
    const apple = await page.evaluate(() => /Mac|iPod|iPhone|iPad/.test(navigator.platform));
    const voiceKeys = apple ? '⌃⇧Space' : 'Ctrl+Shift+Space';
    for (const name of ['More actions', 'Formatting', 'Emoji', voiceLabel]) {
      const button = footer.getByRole('button', { name, exact: true });
      // eslint-disable-next-line no-await-in-loop
      await pointAt(page, button);
      // eslint-disable-next-line no-await-in-loop
      await expect(tooltip).toHaveText(name === voiceLabel ? `${voiceLabel}${voiceKeys}` : name);
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.move(0, 0);
      // eslint-disable-next-line no-await-in-loop
      await expect(tooltip).toHaveCount(0);
    }
    await footer.locator('[data-editable-name="RoomInput"]').fill('A draft with a tooltip.');
    await pointAt(page, footer.getByRole('button', { name: 'Send message', exact: true }));
    await expect(tooltip).toHaveText('Send message');
    await page.mouse.move(0, 0);
    await expect(tooltip).toHaveCount(0);

    const actions = await openComposerMenu(page, footer);
    const microphone = actions.getByRole('menuitem', { name: voiceLabel, exact: true });
    await expect(microphone).toHaveAccessibleName(voiceLabel);
    await expect(microphone).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Space');
    await expect(microphone.locator('kbd[data-keys]')).toHaveAttribute('data-keys', voiceKeys);
    await page.keyboard.press('Escape');

    // The toolbar shows while the pointer rests on the message. The room header
    // has a More Options button too, so look inside the toolbar Reply sits in.
    await reply.hover();
    const toolbar = page.getByRole('button', { name: 'Reply', exact: true }).locator('..');
    for (const name of ['Add Reaction', 'Reply', 'More Options']) {
      const button = toolbar.getByRole('button', { name, exact: true });
      // eslint-disable-next-line no-await-in-loop
      await pointAt(page, button);
      // eslint-disable-next-line no-await-in-loop
      await expect(tooltip).toHaveText(name);
    }
  } finally {
    await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: 'POST',
      accessToken: session.accessToken,
      body: '{}',
    }).catch(() => undefined);
  }
});
