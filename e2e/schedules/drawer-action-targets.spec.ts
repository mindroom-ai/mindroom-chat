import { expect, test } from '@playwright/test';
import { boxedTouchPoint, expectNoCompetingHits, expectPageZoom } from '../helpers/hitAreas';

test.use({
  viewport: { width: 320, height: 844 },
  hasTouch: true,
  reducedMotion: 'reduce',
  locale: 'en-US',
});

for (const triggers of [false, true]) {
  const name = triggers ? 'Triggers' : 'Scheduled tasks';
  test(`keeps ${name} drawer actions and confirmation in their own targets @webkit`, async ({
    page,
  }) => {
    await page.goto(`/e2e/fixtures/room-schedules.html?${triggers ? 'triggers' : 'longAction'}`);
    const zoom = triggers ? 50 : 150;
    await page.locator('html').evaluate(
      (html, { zoom, triggers }) => {
        html.style.fontSize = `${zoom}%`;
        if (!triggers) html.setAttribute('dir', 'rtl');
      },
      { zoom, triggers }
    );
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expectPageZoom(page, zoom);
    if (!triggers) await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    const opener = triggers ? 'Open triggers' : 'Scheduled tasks (3)';
    await page.getByRole('button', { name: opener, exact: true }).click();
    const title = triggers ? /Inbox watch/ : /Morning inbox/;
    const row = page.getByRole('dialog', { name }).getByRole('article').filter({ hasText: title });
    await row.getByRole('button', { name: title }).click();
    const actions = row.getByRole('button', {
      name: triggers
        ? /^(Open thread|Details|Copy ID|Disable)$/
        : /^(Open thread|(?:Details){20}|Copy ID)$/,
    });
    await expect(actions).toHaveCount(triggers ? 4 : 3);
    for (const action of await actions.all()) await boxedTouchPoint(action);
    expect(await row.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

    const icon = row.getByRole('button', { name: triggers ? 'Delete' : 'Cancel', exact: true });
    await icon.scrollIntoViewIfNeeded();
    await expectNoCompetingHits(actions.or(icon));
    const point = await icon.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) + 20 };
    });
    await page.touchscreen.tap(point.x, point.y);
    const keep = row.getByRole('button', { name: 'Keep', exact: true });
    const confirm = row.getByRole('button', {
      name: triggers ? 'Delete trigger' : 'Cancel task',
      exact: true,
    });
    await expect(keep).toBeFocused();
    await boxedTouchPoint(confirm);
    const keepPoint = await boxedTouchPoint(keep);
    await expectNoCompetingHits(keep.or(confirm));
    await page.touchscreen.tap(keepPoint.x, keepPoint.y);
    await expect(confirm).toHaveCount(0);
    await expect(icon).toBeFocused();
    if (triggers) {
      const toggle = await boxedTouchPoint(row.getByRole('button', { name: 'Disable' }));
      await page.touchscreen.tap(toggle.x, toggle.y);
      await expect(row.getByRole('button', { name: 'Enable', exact: true })).toBeVisible();
      await expect(confirm).toHaveCount(0);
    }
  });
}
