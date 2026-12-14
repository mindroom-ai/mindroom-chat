import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { join, PASSWORD, register, say, seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState } from '../helpers/matrix';

test.use({ viewport: { width: 600, height: 300 }, reducedMotion: 'reduce' });

const openFollowUp = async (
  page: Page,
  body: string,
  extra?: Record<string, unknown>,
  preceding = 'The draft is ready for a final review.',
  { rootByReader = false, next = 'Keep a spare copy on the front desk.' } = {}
) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Test homeserver is not running.');
  test.setTimeout(120_000);
  const id = randomUUID().slice(0, 8);
  const reader = await register(`link_reader_${id}`, 'Alex');
  const writer = await register(`link_writer_${id}`, 'Sam');
  const room = await createRoom(HOMESERVER, writer.token, {
    name: 'Print studio',
    invite: [reader.userId],
  });
  await join(reader, room);
  const thread = await say(rootByReader ? reader : writer, room, 'Print proof checklist');
  await say(writer, room, preceding, thread);
  const event = await say(writer, room, body, thread, extra);
  await say(writer, room, 'Please verify the colors before the handoff.', thread);
  await say(writer, room, next, thread);
  await say(writer, room, 'The studio opens at nine tomorrow.', thread);

  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await seedRoomOverviewState({ page, roomId: room, userId: reader.userId, viewMode: 'compact' });
  await page.goto(`/home/${encodeURIComponent(room)}/?threadId=${encodeURIComponent(thread)}`);
  const row = page.locator(`[data-message-id="${event}"]`);
  return { row, writer, room, event };
};

const label = 'the revised print proof';
const intro = 'The latest changes are available here: ';
const proofMarkup = `<a href="https://example.org/print/proof">${label}</a>`;
const proof = {
  msgtype: 'm.text',
  body: `${intro}${label}.`,
  format: 'org.matrix.custom.html',
  formatted_body: `${intro}${proofMarkup}.`,
};

const focusFollowUp = async (row: Locator) => {
  await expect(row).toBeVisible();
  await row.evaluate(async (element) => {
    await document.fonts.ready;
    const scroller = element.closest('[data-thread-header-scroller]')!;
    const inset = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop);
    scroller.scrollTop +=
      element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
  });
  await row.focus();
};

test('Escape returns to the reading row after Add Reaction no longer fits', async ({ page }) => {
  const text = 'The printer approved the final caption proof.';
  const { row } = await openFollowUp(page, text);
  await focusFollowUp(row);
  const reaction = row.getByRole('button', { name: 'Add Reaction', exact: true });
  await expect(reaction).toBeVisible();
  const picker = page.getByRole('textbox', { name: 'Search or Text Reaction', exact: true });
  await reaction.press('Enter', { timeout: 5000 });
  await expect(picker).toBeFocused();
  await page.setViewportSize({ width: 390, height: 300 });
  await expect(reaction).toBeHidden();
  await expect(row.getByRole('button', { name: 'More Options' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(row).toBeFocused();
});

for (const scroll of [false, true]) {
  const target = scroll ? 'the reading row after scrolling' : 'More Options';
  test(`Escape returns to ${target}`, async ({ page }) => {
    const { row } = await openFollowUp(page, proof.body, proof, undefined, {
      next: 'Keep a spare copy on the front desk. '.repeat(40).trim(),
    });
    await focusFollowUp(row);
    const more = row.getByRole('button', { name: 'More Options', exact: true });
    await expect(more).toBeVisible();
    const menu = page.getByRole('menuitem', { name: 'Copy Link', exact: true });
    await more.press('Enter', { timeout: 5000 });
    await expect(menu).toBeVisible();
    if (scroll) {
      await row.evaluate((element) => {
        const scroller = element.closest('[data-thread-header-scroller]')!;
        scroller.scrollTop +=
          element.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top - 8;
      });
      await expect(row.locator('[data-toolbar-fit="hidden"]')).toHaveCount(1);
      await expect(row).toBeInViewport();
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(scroll ? row : more).toBeFocused();
  });
}

test('a cold mouse entry keeps a reading-layout follow-up link still and clickable', async ({
  page,
}) => {
  const { row } = await openFollowUp(page, proof.body, {
    ...proof,
    formatted_body: `<p>${proof.formatted_body}</p>`,
  });
  const toolbar = row.locator('[data-message-toolbar]');
  const link = row.getByRole('link', { name: label, exact: true });
  await expect(link).toBeVisible();
  await page.mouse.move(2, 2);
  await link.evaluate(async (anchor) => {
    await document.fonts.ready;
    anchor.scrollIntoView({ block: 'center', behavior: 'instant' });
    // Let native scrolling and the virtualizer finish before taking the resting sample.
    await new Promise<void>((resolve) => {
      let previous = NaN;
      let since = performance.now();
      const frame = (now: number) => {
        const { top } = anchor.getBoundingClientRect();
        if (top !== previous) since = now;
        previous = top;
        if (now - since >= 100) resolve();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  });
  await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);
  await expect(toolbar).toHaveCount(0);
  const probe = await link.evaluateHandle((anchor) => {
    const body = anchor.closest('[data-reading-body]');
    const message = body?.closest('[data-message-id]');
    let scroller = message?.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!body || !message || !scroller) throw new Error('Expected a Modern reading row');
    const timeline = scroller;
    const rect = anchor.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    const x = rect.right - 2;
    const geometry = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    const read = () => ({
      link: geometry(anchor),
      body: geometry(body),
      row: geometry(message),
      scroll: timeline.scrollTop,
      hits: [rect.left + rect.width / 2, x].map((left) =>
        anchor.contains(document.elementFromPoint(left, y))
      ),
    });
    const before = read();
    const result = new Promise<{
      entered: boolean;
      pointerout: boolean;
      drift?: ReturnType<typeof read>;
    }>((resolve) => {
      window.addEventListener(
        'pointermove',
        (event) => {
          let pointerout = false;
          let drift: ReturnType<typeof read> | undefined;
          const out = () => {
            pointerout = true;
          };
          anchor.addEventListener('pointerout', out, { once: true });
          const until = performance.now() + 650;
          const frame = (now: number) => {
            const sample = read();
            if (JSON.stringify(sample) !== JSON.stringify(before)) drift ??= sample;
            if (now < until) requestAnimationFrame(frame);
            else {
              anchor.removeEventListener('pointerout', out);
              resolve({
                entered: event.isTrusted && anchor.contains(event.target as Node),
                pointerout,
                drift,
              });
            }
          };
          requestAnimationFrame(frame);
        },
        { once: true, capture: true }
      );
    });
    return { x, y, before, result };
  });
  const { x, y, before } = await probe.evaluate(({ x, y, before }) => ({ x, y, before }));
  expect(before.hits).toEqual([true, true]);
  await page.mouse.move(x, y);
  expect(await probe.evaluate(({ result }) => result)).toEqual({
    entered: true,
    pointerout: false,
    drift: undefined,
  });
  await probe.dispose();
  await expect(toolbar.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await toolbar.getByRole('button', { name: 'More Options', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
});

/** Put the follow-up at the sticky header edge and move a real mouse onto its first line. */
const hoverFirstLine = async (page: Page, row: Locator, text: string) => {
  const body = row.locator('[data-reading-body]');
  const target = body.getByText(text, { exact: true });
  await expect(target).toBeVisible();
  await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);
  await page.mouse.move(2, 2);
  await target.evaluate(async (element) => {
    await document.fonts.ready;
    const message = element.closest('[data-message-id]')!;
    const scroller = message.closest('[data-thread-header-scroller]')!;
    const inset = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop);
    scroller.scrollTop +=
      message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  });
  await expect(target).toBeInViewport();
  const line = await target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { x, y, width, height } = range.getClientRects()[0]!;
    return { x, y, width, height };
  });
  await page.mouse.move(line.x + 4, line.y + line.height / 2);
  return { line, toolbar: row.locator('[data-message-toolbar]') };
};

test('an open pill yields to an edited link and returns focus to the message', async ({ page }) => {
  const text = 'The latest changes are ready.';
  const { row, writer, room, event } = await openFollowUp(page, text);
  const { toolbar } = await hoverFirstLine(page, row, text);
  const copy = toolbar.getByRole('button', { name: 'Copy Text', exact: true });
  await copy.focus();
  await expect(copy).toBeFocused();
  const before = await row.boundingBox();
  const pill = (await toolbar.boundingBox())!;
  const longerLabel = `${label} v2`;
  await say(writer, room, `* ${intro}${longerLabel}.`, undefined, {
    'm.relates_to': { rel_type: 'm.replace', event_id: event },
    'm.new_content': {
      ...proof,
      body: `${intro}${longerLabel}.`,
      formatted_body: proof.formatted_body.replace(label, longerLabel),
    },
  });
  const link = row.getByRole('link', { name: longerLabel, exact: true });
  await expect(link).toBeVisible();
  expect(await row.boundingBox()).toEqual(before);
  const edge = (await link.boundingBox())!;
  expect(edge.x + edge.width - 2).toBeGreaterThan(pill.x);
  expect(edge.x + edge.width - 2).toBeLessThan(pill.x + pill.width);
  await expect(copy).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(link).toBeInViewport();
  await link.click({ position: { x: edge.width - 2, y: edge.height / 2 }, trial: true });
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
});

test('short reading messages keep mouse and keyboard actions at 50% Page Zoom', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 300 });
  await seedSettings(page, { pageZoom: 50 });
  const text = 'The proof is ready.';
  const preceding = 'A new print proof.';
  const { row } = await openFollowUp(page, text, undefined, preceding, { rootByReader: true });
  await expect(page.locator('html')).toHaveCSS('font-size', '8px');
  const { toolbar } = await hoverFirstLine(page, row, text);
  await toolbar.getByRole('button', { name: 'More Options', exact: true }).click({ trial: true });
  await page.mouse.move(2, 2);
  await expect(toolbar).toHaveCount(0);
  await row.focus();
  const reaction = toolbar.getByRole('button', { name: 'Add Reaction', exact: true });
  await expect(reaction).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(reaction).toBeFocused();

  const message = page.locator('[data-message-id]').filter({ hasText: preceding });
  await message.evaluate((row) => row.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await message.getByText(preceding, { exact: true }).hover();
  const headed = message.locator('[data-message-toolbar]');
  const sender = message.locator('[data-message-sender-line]');
  await expect(sender).toBeVisible();
  await expect(headed).toBeVisible();
  const header = (await sender.boundingBox())!;
  expect((await headed.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
});

test('the narrow reading toolbar drops quick reactions before regular buttons', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 300 });
  const text = 'Verify the colors before handoff.';
  const { row } = await openFollowUp(page, text);
  const { toolbar, line } = await hoverFirstLine(page, row, text);
  await expect(toolbar.getByRole('button', { name: 'Add Reaction', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'Copy Text', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button')).toHaveCount(4);
  const pill = (await toolbar.boundingBox())!;
  expect(pill.x).toBeGreaterThanOrEqual(line.x + line.width);
});

test('a full-width link leaves More Options reachable in the start gutter', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 300 });
  const text = 'HighResolutionPrintProof'.repeat(4);
  const { row } = await openFollowUp(page, text, {
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://example.org/print/proof">${text}</a>`,
  });
  const { toolbar, line } = await hoverFirstLine(page, row, text);
  const more = toolbar.getByRole('button', { name: 'More Options' });
  await expect(toolbar.getByRole('button')).toHaveCount(1);
  const dots = (await more.boundingBox())!;
  expect(dots.x + dots.width / 2).toBeLessThan(line.x);
  await row.getByRole('link', { name: text }).click({ position: { x: 4, y: 10 }, trial: true });
  await more.click();
  const copyLink = page.getByRole('menuitem', { name: 'Copy Link', exact: true });
  await page.getByRole('menuitem', { name: 'Save for later', exact: true }).click();
  const mark = row.getByRole('img', { name: 'Saved for later' });
  await expect(mark).toBeVisible();
  // The mark changes optimistically; wait for the save and its focus trap to finish.
  await expect(copyLink).toHaveCount(0);

  await row.focus();
  await expect(more).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Remove from Saved', exact: true }).click();
  await expect(copyLink).toHaveCount(0);
  await expect(mark).toHaveCount(0);
});

test('a right-aligned follow-up leaves its hover actions on the free inline-start side', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 300 });
  const text = 'يرجى مراجعة النسخة';
  const { row } = await openFollowUp(page, text, undefined, 'W'.repeat(22));
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  const { toolbar, line } = await hoverFirstLine(page, row, text);
  const more = toolbar.getByRole('button', { name: 'More Options', exact: true });
  await expect(more).toBeVisible();
  const pill = (await toolbar.boundingBox())!;
  expect(pill.x + pill.width).toBeLessThanOrEqual(line.x);
  const bounds = (await row.boundingBox())!;
  expect(pill.y).toBeGreaterThanOrEqual(bounds.y);
  expect(pill.y + pill.height).toBeLessThanOrEqual(bounds.y + bounds.height);
  await more.click();
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
});
