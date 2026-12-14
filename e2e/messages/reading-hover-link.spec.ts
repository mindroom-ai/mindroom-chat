import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { join, PASSWORD, register, say } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState } from '../helpers/matrix';

test.use({ viewport: { width: 600, height: 300 }, reducedMotion: 'reduce' });

test('a cold mouse entry keeps a reading-layout follow-up link still and clickable', async ({
  page,
}) => {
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
  const label = 'the revised print proof';
  const intro = 'The latest changes are available here: ';
  const event = await say(writer, room, `${intro}${label}.`, thread, {
    format: 'org.matrix.custom.html',
    formatted_body: `<p>${intro}<a href="https://example.org/print/proof">${label}</a>.</p>`,
  });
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
