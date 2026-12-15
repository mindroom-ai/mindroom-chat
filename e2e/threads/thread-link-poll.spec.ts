import { expect, test } from '@playwright/test';
import { openMessageMenu } from '../helpers/messageMenu';
import { fillPollEditor, pollEventId, submitPollEditor } from '../helpers/polls';
import { threadRelation } from '../helpers/matrix';
import {
  MAP,
  TIMEOUT,
  checkJump,
  links,
  login,
  panel,
  row,
  seedRooms,
  setupThreadLinkTest,
} from './threadLinkTestHelpers';

setupThreadLinkTest();

test('uses a copied poll permalink for a manual link and an exact reference jump @webkit', async ({
  page,
}) => {
  // Capture the text written by Copy Link without using the shared host clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: string) => {
          document.documentElement.dataset.copiedLink = text;
          return Promise.resolve();
        },
      },
    });
  });
  const { map, printing, route, trail, launch, anchor, send, user } = await seedRooms();
  await login(page, user);
  const threadURL = (roomId: string, root: string) =>
    `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(root)}`;
  await page.goto(threadURL(map, printing));
  await expect(row(page, route)).toBeVisible({ timeout: TIMEOUT });
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Create poll', exact: true })
    .click();
  const question = 'Which route should we survey?';
  await fillPollEditor(page, question, ['Bridge', 'Meadow']);
  const poll = await submitPollEditor(page, question);
  const pollId = await pollEventId(poll);
  await openMessageMenu(page, row(page, pollId), 'survey', false);
  await page.getByRole('menuitem', { name: 'Copy Link', exact: true }).click();
  const copied = page.locator('html');
  await expect(copied).toHaveAttribute('data-copied-link', /\S/);
  const href = (await copied.getAttribute('data-copied-link'))!;
  const copiedUrl = new URL(href);
  expect(copiedUrl.origin).toBe(new URL(page.url()).origin);
  expect(copiedUrl.pathname.split('/').slice(-2).map(decodeURIComponent)).toEqual([map, pollId]);

  await page.goto(threadURL(trail, launch));
  await expect(row(page, anchor)).toBeVisible({ timeout: TIMEOUT });
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Thread options', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
  const picker = page.getByRole('dialog', { name: 'Link a thread…' });
  await picker.getByLabel('Or paste a thread link').fill(href);
  await picker.getByRole('button', { name: 'Link thread', exact: true }).click();
  await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
  await send(trail, `Please vote: ${href}`, threadRelation(launch));
  await links(page).click();
  await expect(panel(page).getByRole('button', { name: MAP, exact: true })).toBeVisible();
  await expect(
    panel(page).getByRole('button', { name: 'Manually linked', exact: true })
  ).toBeVisible();
  await panel(page)
    .getByRole('button', { name: /^Reference\b/ })
    .click();
  await checkJump(page, printing, pollId);
  await links(page).click();
  await expect(
    panel(page).getByRole('button', { name: /Referenced by.*Please vote/ })
  ).toBeVisible();
});
