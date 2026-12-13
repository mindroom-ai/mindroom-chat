import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { matrixFetch } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// Invite takes focus from the overlaid members drawer so a person can start typing right away.
// It stays open after each invitation, says who was invited, and clears the field for the next one.
// Runs in Chromium and in WebKit when PLAYWRIGHT_WEBKIT_EXECUTABLE names it, against the
// disposable homeserver of `just hs-up` or of an e2e slot.
const PASSWORD = 'invite-several-spec-password';
const RUN = Date.now().toString(36);
const VIEWPORT = { width: 800, height: 800 };

// AGENT_UI_SHOTS=<directory> also saves screenshots of the result.
const shot = async (page: Page, name: string) => {
  if (process.env.AGENT_UI_SHOTS)
    await page.screenshot({ path: `${process.env.AGENT_UI_SHOTS}/${name}.png` });
};

test.use({
  viewport: VIEWPORT,
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

const register = (name: string) => registerDisposableUser(`invs_${name}_${RUN}`, PASSWORD);

const inviteTwoInOneDialog = async (page: Page, name: string) => {
  const host = await register(`${name}h`);
  const first = await register(`${name}a`);
  const second = await register(`${name}b`);
  const roomId = await createRoom(HOMESERVER, host.accessToken, {
    name: `Crew room ${name} ${RUN}`,
  });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: host.username,
    password: PASSWORD,
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  // The tablet is too narrow to show the members beside the room, so they have a focus trap.
  await page.getByRole('button', { name: 'Show Members', exact: true }).click({ timeout: 60_000 });
  const members = page.getByRole('dialog', { name: 'Members', exact: true });
  await members.getByRole('button', { name: 'Invite people' }).click();
  const dialog = page.getByRole('dialog', { name: /^Invite/ });
  const field = dialog.getByRole('searchbox');
  await expect(field).toBeFocused();

  const invite = async (userId: string) => {
    // Type without focusing the field ourselves, and check that the address appears in the results.
    await page.keyboard.type(userId);
    await expect(dialog.getByRole('listitem').filter({ hasText: userId })).toBeVisible();
    await page.keyboard.press('Enter');
    // The sheet has a second status region, for hints about the typed ID.
    await expect(dialog.getByRole('status').filter({ hasText: userId })).toHaveCount(1, {
      timeout: 15_000,
    });
  };
  await invite(first.userId);
  // Still open, with an empty field that has the focus for the next person.
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await invite(second.userId);
  await shot(page, `invite-several-${name}`);
  await expect(dialog).toBeVisible();

  const { chunk } = await matrixFetch<{
    chunk: { state_key: string; content: { membership: string } }[];
  }>(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/members?membership=invite`, {
    accessToken: host.accessToken,
  });
  expect(chunk.map((event) => event.state_key).sort()).toEqual(
    [first.userId, second.userId].sort()
  );

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const TITLE = 'the members overlay opens Invite with search focused and allows several invites';

test(`${TITLE} (Chromium)`, async ({ page }) => {
  test.setTimeout(180_000);
  await inviteTwoInOneDialog(page, 'c');
});

test(`${TITLE} (WebKit)`, async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(180_000);
  const browser = await launchWebKit();
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, baseURL });
    await inviteTwoInOneDialog(await context.newPage(), 'w');
  } finally {
    await browser.close();
  }
});
