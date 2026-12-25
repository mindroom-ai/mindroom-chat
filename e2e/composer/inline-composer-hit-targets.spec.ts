import { expect, test, type Page } from '@playwright/test';

const frame = (page: Page) => page.locator('div:has(> [data-editor-layout])');
const control = (page: Page, name: string) =>
  frame(page).getByRole('button', { name, exact: true });
const model = (page: Page) => frame(page).getByRole('button', { name: /^Choose model/ });
const modelPicker = (page: Page) =>
  page.getByRole('dialog', { name: 'Choose model for the next thread' });
const filledEffortBars = (page: Page) =>
  model(page).locator('[data-effort-glyph] rect[data-filled="true"]');

async function chooseMaxEffort(page: Page) {
  await model(page).click();
  const picker = modelPicker(page);
  await picker.getByRole('button', { name: 'Effort for Sketch' }).click();
  await picker.getByRole('radio', { name: 'Max', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(filledEffortBars(page)).toHaveCount(6);
}

async function openComposer(page: Page, zoom: string, width: number) {
  await page.goto('/e2e/fixtures/glass-surfaces.html?composer');
  // Page Zoom changes rem sizes without also scaling fixed-pixel controls.
  await page.evaluate((size) => {
    document.documentElement.style.fontSize = size;
  }, zoom);
  await frame(page).evaluate((editor, size) => {
    editor.style.width = `${size}px`;
  }, width);
  await chooseMaxEffort(page);
}

async function expectWrapping(page: Page) {
  const toolbar = frame(page).getByRole('toolbar');
  await expect(toolbar.locator('button[aria-pressed]')).toHaveCount(11);
  const rows = await toolbar.getByRole('button').evaluateAll((nodes) => {
    const counts = new Map<number, number>();
    nodes.forEach((node) => {
      const y = node.getBoundingClientRect().top;
      counts.set(y, (counts.get(y) ?? 0) + 1);
    });
    return [...counts.values()];
  });
  expect(rows.length).toBeGreaterThan(1);
  expect(Math.min(...rows.slice(0, -1))).toBeGreaterThan(1);
}

async function expectReachable(page: Page) {
  await frame(page).scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      frame(page).evaluate((host) => {
        const box = host.getBoundingClientRect();
        return [...host.querySelectorAll('button')].flatMap((button) => {
          const { left, right, top, bottom } = button.getBoundingClientRect();
          const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return left >= box.left &&
            right <= box.right &&
            top >= box.top &&
            bottom <= box.bottom &&
            button.contains(hit)
            ? []
            : [button.getAttribute('aria-label')];
        });
      })
    )
    .toEqual([]);
}

for (const [width, size, dir] of [
  [840, 32, 'ltr'],
  [336, 28, 'rtl'],
  [288, 24, 'ltr'],
] as const) {
  test(`inline controls are ${size}px squares with a 10px trailing inset at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1300, height: 900 });
    await openComposer(page, '100%', width);
    await page
      .locator('html')
      .evaluate((html, direction) => html.setAttribute('dir', direction), dir);
    const square = async (button: ReturnType<typeof control>) => {
      await expect(button).toHaveCSS('width', `${size}px`);
      await expect(button).toHaveCSS('height', `${size}px`);
    };
    const formatting = control(page, 'Formatting');
    await formatting.hover();
    await square(formatting);
    await formatting.click();
    await square(control(page, 'Bold'));
    await square(control(page, 'Dictate'));
    const send = control(page, 'Send message');
    await square(send);
    const [card, button] = await Promise.all([frame(page).boundingBox(), send.boundingBox()]);
    const end =
      dir === 'rtl' ? button!.x - card!.x : card!.x + card!.width - button!.x - button!.width;
    expect(end).toBeCloseTo(10);
    expect(card!.y + card!.height - button!.y - button!.height).toBeCloseTo(10);
    expect((await model(page).boundingBox())!.width).toBeGreaterThan(size);
  });
}

test('the 288px editor wraps its toolbar at 150% and keeps max effort reachable', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await openComposer(page, '150%', 288);
  await control(page, 'Formatting').click();
  await expectWrapping(page);
  await expectReachable(page);
  await page.mouse.move(0, 0);
  await expect(control(page, 'Bold')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await frame(page).screenshot({ path: testInfo.outputPath('desktop-narrow-pane.png') });

  const picker = modelPicker(page);
  const max = picker.getByRole('button', { name: 'Max', exact: true });
  const high = picker.getByRole('button', { name: 'High', exact: true });
  await model(page).click();
  await expect(max).toHaveAttribute('aria-pressed', 'true');
  await high.click();
  await expect(picker).toBeHidden();
  await expect(model(page)).toHaveAccessibleName(/Sketch · High$/);

  await control(page, 'Hide formatting').click();
  await model(page).click();
  await expect(high).toHaveAttribute('aria-pressed', 'true');
  await max.click();
  await expect(picker).toBeHidden();
  await expect(model(page)).toHaveAccessibleName(/Sketch · Max$/);
  await expect(filledEffortBars(page)).toHaveCount(6);

  await page.emulateMedia({ forcedColors: 'active' });
  await model(page).press('Enter');
  await expect(picker).toBeVisible();
  await expect(model(page)).toHaveCSS('forced-color-adjust', 'none');
  const systemColors = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.forcedColorAdjust = 'none';
    probe.style.backgroundColor = 'Highlight';
    probe.style.color = 'HighlightText';
    document.body.append(probe);
    const { backgroundColor, color } = getComputedStyle(probe);
    probe.remove();
    return { backgroundColor, color };
  });
  await expect
    .poll(() =>
      model(page).evaluate((button) => {
        const { backgroundColor, color } = getComputedStyle(button);
        return { backgroundColor, color };
      })
    )
    .toEqual(systemColors);
});

test.describe('coarse pointer', () => {
  test.use({ hasTouch: true, viewport: { width: 1300, height: 1100 } });

  test('wide touch tools own separate halves at 50% and fit expanded at 720px', async ({
    page,
  }) => {
    await openComposer(page, '50%', 720);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await control(page, 'Formatting').tap();
    const toolbar = frame(page).getByRole('toolbar');
    await expect(toolbar.locator('button[aria-pressed]')).toHaveCount(11);
    await expectReachable(page);
    const box = async (name: string) => (await control(page, name).boundingBox())!;
    expect((await box('Bold')).y).toBeCloseTo((await box('Send message')).y);

    for (const [from, to] of [
      ['More actions', 'Emoji'],
      ['Dictate', 'Send message'],
    ] as const) {
      const [left, right] = await Promise.all([box(from), box(to)]);
      const gap = right.x - (left.x + left.width);
      expect(gap).toBeGreaterThan(0);
      const names = await frame(page).evaluate(
        (host, { edge, gap, y }) =>
          [0.25, 0.75].map((fraction) =>
            document
              .elementsFromPoint(edge + gap * fraction, y)
              .filter((element) => host.contains(element) && element.matches('button'))
              .map((element) => element.getAttribute('aria-label'))
          ),
        { edge: left.x + left.width, gap, y: left.y + left.height / 2 }
      );
      expect(names, `${from} and ${to}`).toEqual([[from], [to]]);
    }

    const [chip, more] = await Promise.all([model(page).boundingBox(), box('More actions')]);
    const halfGap = (more.x - (chip!.x + chip!.width)) / 2;
    const modelReach = await model(page).evaluate(
      (element) => -parseFloat(getComputedStyle(element, '::after').right)
    );
    expect(modelReach).toBeLessThanOrEqual(halfGap);
  });

  for (const zoom of ['50%', '150%']) {
    test(`128px touch editor keeps its wrapped controls reachable at ${zoom}`, async ({ page }) => {
      await openComposer(page, zoom, 128);
      await expectReachable(page);
      await control(page, 'Formatting').tap();
      await expectWrapping(page);
      await expectReachable(page);
      await control(page, 'Dictate').tap();
      await expect(page.getByRole('status')).toHaveText('Dictate');
      await control(page, 'Send message').tap();
      await expect(page.getByRole('status')).toHaveText('Send');
      await control(page, 'Hide formatting').tap();
      await expectReachable(page);
    });
  }

  for (const [width, direction] of [
    [72, 'rtl'],
    [84, 'ltr'],
  ] as const) {
    test(`touch Bold marks only the settled selection at ${width}px (${direction})`, async ({
      page,
    }) => {
      await openComposer(page, '150%', width);
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const text = frame(page).locator('[contenteditable="true"]');
      await text.fill('format me');
      await text.locator('[data-slate-string]').evaluate((leaf) => {
        const node = leaf.firstChild;
        if (node?.textContent !== 'format me') throw new Error('missing draft text');
        window.getSelection()?.setBaseAndExtent(node, 7, node, 9);
      });
      const expectSelection = () =>
        expect
          .poll(() =>
            frame(page).evaluate((host) => ({
              dom: window.getSelection()?.toString(),
              slate: host
                .querySelector('[data-slate-selection]')
                ?.getAttribute('data-slate-selection'),
            }))
          )
          .toEqual({ dom: 'me', slate: 'me' });
      await expectSelection();
      await control(page, 'Formatting').tap();
      await expectWrapping(page);
      await expectReachable(page);
      await expect(text).toBeFocused();
      await expectSelection();
      await control(page, 'Bold').tap();
      await expect.poll(() => text.locator('strong').allTextContents()).toEqual(['me']);
      await expect(text).toBeFocused();
      await expect(control(page, 'Bold')).toHaveAttribute('aria-pressed', 'true');
      await control(page, 'Hide formatting').tap();
      await expect(text).toBeFocused();
    });
  }

  test('a short 336px pane scrolls the formats without hiding Send', async ({ page }) => {
    await openComposer(page, '150%', 336);
    await page.setViewportSize({ width: 1300, height: 210 });
    await control(page, 'Formatting').tap();
    await expectWrapping(page);
    const toolbar = frame(page).getByRole('toolbar');
    expect(await toolbar.evaluate((node) => node.scrollHeight)).toBeGreaterThan(
      await toolbar.evaluate((node) => node.clientHeight)
    );
    await control(page, 'Send message').tap();
    await expect(page.getByRole('status')).toHaveText('Send');
    await control(page, 'Hide formatting').tap();
    await expect(toolbar).toHaveCount(0);
  });

  test('the Dictate and Send touch layers own separate halves of the gap at 150% zoom', async ({
    page,
  }) => {
    await openComposer(page, '150%', 360);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const left = (await control(page, 'Dictate').boundingBox())!;
    const right = (await control(page, 'Send message').boundingBox())!;
    for (const name of ['Dictate', 'Send message']) {
      const target = control(page, name);
      await expect(target).toBeVisible();
      expect(
        await target.evaluate((button) => {
          const { left, width, top, height } = button.getBoundingClientRect();
          return [-21, 21].every((offset) =>
            button.contains(document.elementFromPoint(left + width / 2, top + height / 2 + offset))
          );
        })
      ).toBe(true);
    }
    const gap = right.x - (left.x + left.width);
    expect(gap).toBeGreaterThan(0);
    const y = left.y + left.height / 2;
    await page.touchscreen.tap(left.x + left.width + gap * 0.25, y);
    await expect(page.getByRole('status')).toHaveText('Dictate');
    await page.touchscreen.tap(right.x - gap * 0.25, y);
    await expect(page.getByRole('status')).toHaveText('Send');
  });
});
