import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { fingersOn } from '../helpers/fingers';
import {
  createPrivateRoom,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
  sendThreadInRoom,
  threadRelation,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import { card, openThread, skipWithoutHomeserver } from './thread-keys-fixture';

const QUESTION = 'Which seeds should we order?';
const ANSWER = 'Two packets of marigolds';
const DRAFT = 'Check the seed inventory on Saturday';
const main = (page: Page) => page.getByTestId('thread-column');
const back = (page: Page) => main(page).getByRole('button', { name: 'Back', exact: true });
const question = (pane: Locator) => pane.getByRole('region', { name: QUESTION });
const composer = (pane: Locator) => pane.locator('[data-editable-name="RoomInput"]');
const addressed = (page: Page, root: string | null) =>
  expect.poll(() => openThread(page)).toBe(root);

const openGarden = async (page: Page, tag: string) => {
  const user = await registerDisposableUser(
    `unfinished_${tag}_${Date.now().toString(36)}`,
    'seed-order-test-only'
  );
  const agent = await registerAgentAccount(HOMESERVER, 'garden_questions');
  const garden = await createPrivateRoom(HOMESERVER, user.accessToken, {
    name: 'Garden',
    invite: [agent.userId],
  });
  const shed = await createPrivateRoom(HOMESERVER, user.accessToken, { name: 'Shed' });
  await joinRoom(HOMESERVER, agent.accessToken, garden);
  const seed = async (title: string) => {
    const { rootId } = await sendThreadInRoom(HOMESERVER, user.accessToken, garden, {
      rootBody: title,
      replyBody: `First notes: ${title}`,
    });
    return rootId;
  };
  const root = await seed('Order seeds');
  await sendRoomMessage(HOMESERVER, agent.accessToken, garden, {
    msgtype: 'm.notice',
    body: QUESTION,
    'io.mindroom.workflow_question': {
      run: 'wf-00000000000000000000000000000001',
      node: 'choose-seeds',
      question_id: 'seed-order',
      requester: user.userId,
      text: QUESTION,
      status: 'open',
    },
    ...threadRelation(root),
  });
  const other = await seed('Clean the greenhouse');
  await page.setViewportSize({ width: 1600, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await page.goto(`/home/${encodeURIComponent(garden)}/`);
  await setRoomCompact(page, true);
  await expect(card(page, root)).toBeVisible();
  await expect(card(page, other)).toBeVisible();
  return { root, other, garden, shed };
};

test.beforeEach(skipWithoutHomeserver);

test('a cancelled swipe keeps the workflow answer and composer draft', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Touch gestures use Chromium CDP');
  test.setTimeout(180_000);
  const { root } = await openGarden(page, 'swipe');
  const field = question(main(page)).getByRole('textbox');
  const draft = composer(main(page));
  await card(page, root).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(back(page)).toBeInViewport();
  await field.fill(ANSWER);
  await draft.fill(DRAFT);
  await back(page).focus();
  const touch = await fingersOn(page);
  await touch('touchStart', [[1, 4, 420]]);
  try {
    for (let x = 28; x <= 292; x += 24) {
      // eslint-disable-next-line no-await-in-loop
      await touch('touchMove', [[1, x, 420]]);
    }
    await expect(page.locator('[data-swipe-over-thread][data-swiping]')).toBeVisible();
    await touch('touchMove', [[1, 4, 420]]);
  } finally {
    await touch('touchEnd', []);
  }
  await expect(page.locator('[data-swipe-over-thread]')).toHaveCount(0);
  await addressed(page, root);
  await expect(field).toBeVisible();
  await expect(draft).toBeVisible();
  await expect(field).toHaveValue(ANSWER);
  await expect(draft).toHaveText(DRAFT);
});

test('unfinished kept-thread work survives main-thread changes and blocks replacement', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { root, other, garden, shed } = await openGarden(page, 'kept');
  const nav = page.getByTestId('resizable-page-nav');
  const side = page.getByTestId('second-thread-panel');
  const region = question(side);
  const field = region.getByRole('textbox');
  const draft = composer(side);
  const expectPinned = async () => {
    await expect(side).toHaveCount(1);
    await expect(region).toBeVisible();
    await expect(draft).toHaveText(DRAFT);
  };
  const expectKept = async () => {
    await expectPinned();
    await expect(field).toHaveValue(ANSWER);
  };
  await card(page, root).click({ modifiers: ['ControlOrMeta'] });
  await field.fill(ANSWER);
  await draft.fill(DRAFT);
  await card(page, other).click();
  await addressed(page, other);
  await expectKept();
  await back(page).click();
  await addressed(page, null);
  await expectKept();

  await nav.getByRole('link', { name: 'Shed', exact: true }).click();
  await expect(page).toHaveURL((url) => decodeURIComponent(url.pathname).includes(shed));
  await expect(page.getByRole('heading', { name: 'Shed', exact: true })).toBeVisible();
  await expectKept();
  await nav.getByRole('link', { name: 'Garden', exact: true }).click();
  await expect(page).toHaveURL((url) => decodeURIComponent(url.pathname).includes(garden));
  await expect(card(page, other)).toBeVisible();
  await expectKept();

  await nav.getByRole('link', { name: 'All threads', exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/threads/');
  await expect(page.locator('[data-space-threads-list]')).toBeVisible();
  await expectPinned();
  await page.goBack();
  await expect(page).toHaveURL((url) => decodeURIComponent(url.pathname).includes(garden));
  await expect(card(page, other)).toBeVisible();
  await expectPinned();

  await field.fill(ANSWER);
  await card(page, other).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByText('Finish or cancel your current work, then try again.')).toBeVisible();
  await expectKept();
  await field.clear();
  await expect(draft).toHaveText(DRAFT);
  await card(page, other).click({ modifiers: ['ControlOrMeta'] });
  await expect(side.getByText('First notes: Clean the greenhouse', { exact: true })).toBeVisible();
  await card(page, root).click({ modifiers: ['ControlOrMeta'] });
  await expectPinned();

  await field.fill(ANSWER);
  await card(page, other).click();
  await addressed(page, other);
  const mainDraft = composer(main(page));
  const mainText = 'Check the greenhouse vents';
  await mainDraft.fill(mainText);
  await expectKept();
  await side.getByRole('button', { name: 'Close thread', exact: true }).click();
  await expect(side).toHaveCount(0);
  await addressed(page, other);
  await expect(mainDraft).toBeVisible();
  await expect(mainDraft).toHaveText(mainText);
});
