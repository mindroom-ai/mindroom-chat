import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import {
  expect,
  messageRow,
  openLobby,
  openThread,
  sendFromComposer,
  showThread,
  startThread,
  test,
  uniqueWord,
  waitForAgentReply,
} from '../helpers/agentStack';

// The model badge and the thread model picker with a live MindRoom backend: the picker discovers
// a catalog over encrypted to-device messages, sends `!model <key>`, and the next reply runs on
// that model (the backend names it in the reply's `io.mindroom.ai_run` metadata).
test.describe.configure({ timeout: 300_000 });

// AGENT_UI_SHOTS=<directory> also saves screenshots of the result.
const shot = async (page: Page, name: string) => {
  if (process.env.AGENT_UI_SHOTS)
    await page.screenshot({ path: `${process.env.AGENT_UI_SHOTS}/${name}.png` });
};

/**
 * The agent's confirmation of a typed thread model change: the thread's model change line
 * (`operation`: `set` or `reset`), or the reply of a backend that sends no result for a typed
 * command, which says `reply`.
 */
const typedConfirmation = (page: Page, operation: 'set' | 'reset', reply: string) =>
  page.locator(`[data-model-change="${operation}"]`).or(page.getByText(reply)).last();

// A model's own row starts with its name; "Agent default" names the models the agents fall back to.
const named = (name: string): RegExp =>
  new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
// The button without a thread model; a runtime that names no source shows "Default".
const UNCHOSEN = /^(Agent default|Default)/;

test('a thread switches to another model from the picker, and the choice survives a reload', async ({
  page,
  stack,
}) => {
  const { first, second } = stack.models;
  await openLobby(page, stack);
  const word = uniqueWord('model');
  const rootId = await startThread(stack, `${word} first question`);
  await showThread(page, stack, rootId);

  const firstReply = await waitForAgentReply(
    stack,
    rootId,
    (body) => body.includes('first question'),
    {
      modelId: first.id,
    }
  );
  const firstRow = messageRow(page, firstReply.event_id);
  await expect(firstRow).toContainText(`You said: ${word} first question`);
  // The badge under the agent's avatar names the model that answered.
  await expect(firstRow).toContainText(first.displayName);

  const chip = page.getByRole('button', { name: 'Choose model' });
  await expect(chip).toHaveText(UNCHOSEN, { timeout: 60_000 });
  await chip.click();
  const models = page.getByRole('grid', { name: 'Models' });
  await expect(models.getByRole('button', { name: named(second.displayName) })).toBeVisible({
    timeout: 60_000,
  });
  await expect(models.getByRole('button', { name: named(first.displayName) })).toBeVisible();
  await models.getByRole('button', { name: named(second.displayName) }).click();
  await expect(chip).toHaveText(second.displayName, { timeout: 60_000 });
  // The runtime confirms the switch in the thread, which shows it as one line.
  await expect(page.locator('[data-model-change="set"]')).toHaveText(
    `Model set${second.displayName}`,
    { timeout: 60_000 }
  );

  await sendFromComposer(page, 'second question');
  const secondReply = await waitForAgentReply(
    stack,
    rootId,
    (body) => body.includes('second question'),
    {
      modelId: second.id,
    }
  );
  const secondRow = messageRow(page, secondReply.event_id);
  await expect(secondRow).toContainText('You said: second question', { timeout: 30_000 });
  await expect(secondRow).toContainText(second.displayName);

  // After a reload the chip discovers the thread's model again. The picker collects
  // answers for its whole discovery window (MODEL_TIMEOUT, 12 s) before it shows one.
  await openThread(page, stack, rootId);
  await expect(chip).toHaveText(second.displayName, { timeout: 45_000 });
});

test('a thread runs a model at the reasoning level picked from its own row @webkit', async ({
  page,
  stack,
}) => {
  const think = stack.reasoningModel;
  if (process.env.E2E_REQUIRE_AGENT_STACK === '1')
    expect(think, 'the required backend offers a reasoning model').toBeTruthy();
  test.skip(!think, 'the backend offers no reasoning levels (MindRoom #4119)');
  if (!think) return;
  const { first } = stack.models;
  await openLobby(page, stack);
  const word = uniqueWord('effort');
  const rootId = await startThread(stack, `${word} first question`);
  await showThread(page, stack, rootId);
  await waitForAgentReply(stack, rootId, (body) => body.includes('first question'), {
    modelId: first.id,
  });

  const chip = page.getByRole('button', { name: 'Choose model' });
  await expect(chip).toHaveText(UNCHOSEN, { timeout: 60_000 });
  const footer = chip.locator('xpath=ancestor::*[@data-room-footer][1]');
  await footer.getByRole('button', { name: 'Formatting', exact: true }).click();
  await expect(footer.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  await chip.click();
  const models = page.getByRole('grid', { name: 'Models' });
  const row = models.getByRole('button', { name: named(think.displayName) });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await models.getByRole('button', { name: `Effort for ${think.displayName}` }).click();
  const levels = page.getByRole('radiogroup', { name: `Effort for ${think.displayName}` });
  await expect(levels.getByRole('radio')).toHaveText(['Low', 'MediumDefault', 'High']);
  const applied = page.locator('[data-model-change="set"]');
  await expect(chip).toHaveText(UNCHOSEN);
  await expect(applied).toHaveCount(0);
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(chip).toHaveText(`${think.displayName} · High`, { timeout: 60_000 });
  await expect(applied).toHaveText([`Model set${think.displayName} · High`], { timeout: 60_000 });
  await footer.getByRole('button', { name: 'Hide formatting', exact: true }).click();
  await expect(chip).toHaveText(`${think.displayName} · High`);
  await shot(page, `effort-chip-${test.info().project.name}`);

  await sendFromComposer(page, `${word} second question`);
  await waitForAgentReply(stack, rootId, (body) => body.includes('second question'), {
    modelId: think.id,
  });
  const requests = readFileSync(stack.stubRequests, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { model: string; user: string; reasoning_effort?: string })
    .filter((request) => request.model === think.id && request.user.includes(`${word} second`));
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.map((request) => request.reasoning_effort)).toContain('high');

  // After a reload the chip discovers the level again.
  await openThread(page, stack, rootId);
  await expect(chip).toHaveText(`${think.displayName} · High`, { timeout: 45_000 });
});

test(
  'a typed !model command moves the thread model chip without a reload',
  { tag: '@webkit' },
  async ({ page, stack }) => {
    const { first, second } = stack.models;
    await openLobby(page, stack);
    const word = uniqueWord('typedmodel');
    const rootId = await startThread(stack, `${word} first question`);
    await showThread(page, stack, rootId);
    await waitForAgentReply(stack, rootId, (body) => body.includes('first question'), {
      modelId: first.id,
    });
    const chip = page.getByRole('button', { name: 'Choose model' });
    await expect(chip).toHaveText(UNCHOSEN, { timeout: 60_000 });

    await sendFromComposer(page, `!model ${second.key}`);
    await expect(typedConfirmation(page, 'set', `This thread now uses ${second.key}`)).toBeVisible({
      timeout: 60_000,
    });
    // The chip follows the agent's answer well inside the picker's 12 s discovery window.
    await expect(chip).toHaveText(second.displayName, { timeout: 10_000 });
    await shot(page, `typed-model-chip-${test.info().project.name}`);

    await sendFromComposer(page, '!model reset');
    await expect(typedConfirmation(page, 'reset', 'Thread model override removed')).toBeVisible({
      timeout: 60_000,
    });
    await expect(chip).toHaveText(UNCHOSEN, { timeout: 10_000 });
  }
);

test(
  'a !model typed while the thread model discovery runs reaches the chip',
  { tag: '@webkit' },
  async ({ page, stack }) => {
    const { first, second } = stack.models;
    const word = uniqueWord('earlymodel');
    const rootId = await startThread(stack, `${word} first question`);
    await waitForAgentReply(stack, rootId, (body) => body.includes('first question'), {
      modelId: first.id,
    });
    // A fresh load of the finished thread, then the command inside the chip's 12 s discovery
    // window, once a runtime has answered discovery (the live test typed 1.5 s after opening;
    // a busy runner can take a few seconds to answer). The chip appeared 12 s after the thread
    // opened, as the default, although the agent had already confirmed the switch.
    await openThread(page, stack, rootId);
    await page.waitForTimeout(5_000);
    const chip = page.getByRole('button', { name: 'Choose model' });
    const chipWhenTyped = (await chip.isVisible()) ? await chip.innerText() : 'none';
    await sendFromComposer(page, `!model ${second.key}`);
    await expect(typedConfirmation(page, 'set', `This thread now uses ${second.key}`)).toBeVisible({
      timeout: 60_000,
    });
    await expect(chip, `the chip read "${chipWhenTyped}" when the command was typed`).toHaveText(
      second.displayName,
      { timeout: 10_000 }
    );
    await shot(page, `early-model-chip-${test.info().project.name}`);
    // The answer from before the command does not come back when the discovery window ends.
    await page.waitForTimeout(13_000);
    await expect(chip).toHaveText(second.displayName);
  }
);
