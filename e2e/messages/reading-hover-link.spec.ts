import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { join, PASSWORD, register, say } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState } from '../helpers/matrix';

test.use({ viewport: { width: 600, height: 300 }, reducedMotion: 'reduce' });

const openFollowUp = async (page: Page, body: string, extra?: Record<string, unknown>) => {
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
  const thread = await say(writer, room, 'Print proof checklist');
  await say(writer, room, 'The draft is ready for a final review.', thread);
  const event = await say(writer, room, body, thread, extra);
  await say(writer, room, 'Please verify the colors before the handoff.', thread);
  await say(writer, room, 'Keep a spare copy on the front desk.', thread);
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

/** Bring the first line up under the sticky thread header, where the pill travels into it. */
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
    // Raise the row just enough to bring the pill down into the visible first line.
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
    const { left, right, top, height } = range.getClientRects()[0]!;
    return { left, right, top, height };
  });
  await page.mouse.move(line.left + 4, line.top + line.height / 2);
  const toolbar = row.locator('[data-message-toolbar]');
  await expect(toolbar).toHaveCount(1);
  await row.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  return { line, toolbar };
};

test('an incoming one-line edit keeps its new link clear of the open reading toolbar', async ({
  page,
}) => {
  const text = 'The latest changes are ready.';
  const { row, writer, room, event } = await openFollowUp(page, text);
  const { toolbar, line } = await hoverFirstLine(page, row, text);
  await expect(toolbar.getByRole('button', { name: 'Add Reaction', exact: true })).toBeVisible();
  const pill = (await toolbar.boundingBox())!;
  const y = line.top + line.height / 2;
  expect(pill.y).toBeLessThan(y);
  expect(pill.y + pill.height).toBeGreaterThan(y);
  const before = await row.boundingBox();
  await say(writer, room, `* ${proof.body}`, undefined, {
    'm.relates_to': { rel_type: 'm.replace', event_id: event },
    'm.new_content': proof,
  });
  const link = row.getByRole('link', { name: label, exact: true });
  await expect(link).toBeVisible();
  expect(await row.boundingBox()).toEqual(before);
  const box = (await link.boundingBox())!;
  const rightEdge = box.x + box.width - 2;
  expect(rightEdge).toBeGreaterThan(pill.x);
  expect(rightEdge).toBeLessThan(pill.x + pill.width);
  await expect
    .poll(() =>
      link.evaluate((anchor) => {
        const { right, top, height } = anchor.getBoundingClientRect();
        return anchor.contains(document.elementFromPoint(right - 2, top + height / 2));
      })
    )
    .toBe(true);
  await expect(toolbar.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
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
  expect(pill.x).toBeGreaterThanOrEqual(line.right);
});

test('a right-aligned follow-up leaves its hover actions on the free inline-start side', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 300 });
  const text = 'يرجى مراجعة النسخة';
  const { row } = await openFollowUp(page, text);
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  const { toolbar, line } = await hoverFirstLine(page, row, text);
  const more = toolbar.getByRole('button', { name: 'More Options', exact: true });
  await expect(more).toBeVisible();
  const pill = (await toolbar.boundingBox())!;
  expect(pill.x + pill.width).toBeLessThanOrEqual(line.left);
  await more.click();
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
});
