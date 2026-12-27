/* eslint-disable no-await-in-loop -- Menus share focus and must open sequentially. */
import { type Locator, expect, test } from '@playwright/test';
import { fingersOn } from '../helpers/fingers';
import { expectFloatingNavHeader, pixelDifference, sampleScreenshot } from '../helpers/glassVisual';

for (const theme of ['silver', 'dark']) {
  test(`pack actions stay below the scrolling title in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 620 });
    await page.goto(`/e2e/fixtures/glass-surfaces.html?menus&viewer=pack&theme=${theme}`);
    const title = page.locator('header');
    const scroll = title.locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
    await page.getByRole('button', { name: 'Both', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'Emoji', exact: true }).click();
    const actions = page
      .getByRole('button', { name: 'Apply Changes', exact: true })
      .locator('xpath=../../..');
    await scroll.evaluate((element) => {
      element.scrollTop = 250;
    });
    const expectBelowTitle = async () => {
      await expect
        .poll(async () => {
          const header = (await title.boundingBox())!;
          return (await actions.boundingBox())!.y - header.y - header.height;
        })
        .toBeGreaterThan(0);
    };
    await expectBelowTitle();
    // Follow the measured height when a responsive title gets taller.
    await title.evaluate((element) => {
      element.style.height = '86px';
    });
    await expectBelowTitle();
  });

  test(`short text viewers fill their scrolling canvas in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 620 });
    await page.goto(`/e2e/fixtures/glass-surfaces.html?menus&viewer=text&theme=${theme}`);
    const pre = page.locator('pre');
    await expect(pre).toHaveText('Short file');
    const text = (await pre.boundingBox())!;
    const viewport = (await pre
      .locator('xpath=ancestor::*[@data-y-scrollbar-width][1]')
      .boundingBox())!;
    const [canvas, right, bottom] = await sampleScreenshot(page, [
      { x: text.x + 4, y: text.y + 8 },
      { x: viewport.x + viewport.width - 20, y: text.y + 8 },
      { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height - 24 },
    ]);
    expect(pixelDifference(canvas!, right!), 'Canvas fills scrollbar gutter').toBeLessThan(3);
    expect(
      pixelDifference(canvas!, bottom!),
      'Canvas fills empty area below short text'
    ).toBeLessThan(3);
  });

  test(`nested titles keep the surrounding panel color in ${theme}`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 390, height: 480 });
    await page.goto(`/e2e/fixtures/glass-surfaces.html?menus&theme=${theme}`);
    await page.getByRole('button', { name: 'Open filters' }).click();
    const title = page.locator('header').filter({ hasText: 'Filters' });
    const scroll = await expectFloatingNavHeader(title, { inheritsPanelTint: true });
    await page.mouse.move(1, 1);
    const bounds = (await title.boundingBox())!;
    // Empty regions above/below the seam must match, not form a separately tinted band.
    const [header, body] = await sampleScreenshot(page, [
      { x: bounds.x + bounds.width - 68, y: bounds.y + bounds.height / 2 },
      { x: bounds.x + bounds.width - 68, y: bounds.y + bounds.height + 22 },
    ]);
    expect(pixelDifference(header!, body!), 'Header matches its enclosing panel').toBeLessThan(9);
    if (browserName === 'chromium') {
      // A new backdrop root can match the colors by disabling nested blur entirely.
      // Verify painted blur over real scrolling text, not just its computed CSS.
      await scroll.evaluate((element) => {
        element.scrollTop = 145;
      });
      // The dense tint a scrolled title takes would hide the difference; compare the blur alone.
      await title.evaluate((element) => {
        element.style.setProperty('background-color', 'transparent');
      });
      const points = Array.from({ length: 200 }, (_, index) => ({
        x: bounds.x + 24 + (index % 40) * 3,
        y: bounds.y + bounds.height - 18 + Math.floor(index / 40) * 3,
      }));
      const blurred = await sampleScreenshot(page, points);
      await title.evaluate((element) => element.style.setProperty('backdrop-filter', 'none'));
      const unblurred = await sampleScreenshot(page, points);
      await title.evaluate((element) => element.style.removeProperty('backdrop-filter'));
      await title.evaluate((element) => element.style.removeProperty('background-color'));
      expect(
        blurred.reduce((sum, pixel, index) => sum + pixelDifference(pixel, unblurred[index]!), 0),
        'Scrolling text is visibly blurred beneath the title'
      ).toBeGreaterThan(500);
    }
    await page.emulateMedia({ contrast: 'more' });
    await expect(title).toHaveCSS('backdrop-filter', 'none');
    await expect(title).toHaveCSS('background-color', /^rgb\(/);
  });

  test(`scrolling titles leave the panel rim sharp in ${theme}`, async ({ page }) => {
    test.skip(theme !== 'dark', "Silver's rim is too close to its background to measure");
    await page.setViewportSize({ width: 390, height: 480 });
    await page.goto(`/e2e/fixtures/glass-surfaces.html?menus&theme=${theme}`);
    await page.getByRole('button', { name: 'Open filters' }).click();
    const title = page.locator('header').filter({ hasText: 'Filters' });
    await title.evaluate((element) =>
      Promise.all(
        element
          .closest('body > *')!
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished)
      )
    );
    await page.mouse.move(1, 1);
    const bounds = (await title.boundingBox())!;
    // Chromium's title blur otherwise smears the panel's 1px rim into a band along the edge.
    // Sample below the title text and clear of the rounded corner.
    const y = bounds.y + bounds.height - 10;
    const [rim, edge, inner] = await sampleScreenshot(page, [
      { x: bounds.x, y },
      { x: bounds.x + 3, y },
      { x: bounds.x + 24, y },
    ]);
    expect(pixelDifference(rim!, inner!), 'Rim is drawn crisply over the title').toBeGreaterThan(
      60
    );
    expect(pixelDifference(edge!, inner!), 'Title edge matches its interior').toBeLessThan(9);
  });

  test(`custom menus keep flat scrolling titles and keyboard selection in ${theme}`, async ({
    page,
  }, testInfo) => {
    for (const width of [390, 900]) {
      await page.setViewportSize({ width, height: 620 });
      await page.goto(`/e2e/fixtures/glass-surfaces.html?menus&theme=${theme}`);
      const trigger = page.getByRole('button', { name: /^Choose model / });
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
      // A compact menu above its button, inside the window.
      const menu = (await dialog.boundingBox())!;
      const button = (await trigger.boundingBox())!;
      expect(menu.y + menu.height).toBeLessThanOrEqual(button.y);
      expect(menu.x).toBeGreaterThanOrEqual(0);
      expect(menu.x + menu.width).toBeLessThanOrEqual(width);
      expect(menu.width).toBeLessThanOrEqual(Math.min(424, width - 24));
      // 24 models: a filter field above them, which keeps focus and stays while they scroll.
      const search = dialog.getByRole('searchbox', { name: 'Search models' });
      await expect(search).toBeFocused();
      const field = (await search.boundingBox())!;
      const last = dialog.getByRole('button', { name: /^Studio model 24 / });
      const rows = (await dialog.getByRole('grid', { name: 'Models' }).boundingBox())!;
      const viewport = (await dialog
        .getByRole('grid', { name: 'Models' })
        .locator('..')
        .boundingBox())!;
      await page.mouse.move(rows.x + rows.width / 2, viewport.y + viewport.height - 24);
      await page.mouse.wheel(0, rows.height);
      await expect(last).toBeInViewport({ ratio: 1 });
      expect((await search.boundingBox())!.y).toBe(field.y);
      await expect(search).toBeFocused();
      await page.keyboard.press('ArrowDown');
      const activeId = await search.getAttribute('aria-activedescendant');
      const option = page.locator(`[id="${activeId}"]`);
      await expect(option).toBeInViewport({ ratio: 1 });
      expect((await option.boundingBox())!.y).toBeGreaterThanOrEqual(field.y + field.height);
      await page.mouse.move(1, 1);
      await page.screenshot({ path: testInfo.outputPath(`models-${width}.png`), scale: 'css' });
      await search.fill('Studio model 24');
      const match = dialog.getByRole('button', { name: /^Studio model 24 / });
      await expect(match).toBeVisible();
      await expect(search).toHaveAttribute(
        'aria-activedescendant',
        (await match.locator('xpath=../..').getAttribute('id'))!
      );
      await page.keyboard.press('Enter');
      await expect(page.locator('output')).toHaveText('model-24');
      await expect(dialog).toBeHidden();
      await trigger.click();
      await expect(dialog).toBeVisible();
      const aboveButton = async () => {
        const shrunk = (await dialog.boundingBox())!;
        return shrunk.y >= 0 && shrunk.y + shrunk.height <= (await trigger.boundingBox())!.y;
      };
      // A phone's keyboard shrinks the window under the open menu, which stays above its button.
      await page.setViewportSize({ width, height: 420 });
      await expect.poll(aboveButton).toBe(true);
      // Where it pans only the visual viewport, useMobileKeyboardViewportFix shortens #root a
      // frame later. With the button at the foot of #root, as the composer is, the menu follows.
      await page.setViewportSize({ width, height: 620 });
      await trigger.evaluate((button) => {
        document.getElementById('root')!.style.position = 'relative';
        button.closest<HTMLElement>('div[style*="fixed"]')!.style.position = 'absolute';
      });
      await page.evaluate(() =>
        document.documentElement.style.setProperty('--app-height', '360px')
      );
      await expect.poll(async () => (await trigger.boundingBox())!.y).toBeLessThan(360);
      await expect.poll(aboveButton).toBe(true);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    }

    await page.setViewportSize({ width: 390, height: 480 });
    const openFilters = page.getByRole('button', { name: 'Open filters' });
    // macOS WebKit does not focus a clicked button, so Escape could not return focus to it.
    await openFilters.focus();
    await openFilters.press('Enter');
    const title = page.locator('header').filter({ hasText: 'Filters' });
    const scroll = await expectFloatingNavHeader(title, { inheritsPanelTint: true });
    await scroll.evaluate((element) => {
      element.scrollTop = 200;
    });
    await expectFloatingNavHeader(title, { inheritsPanelTint: true });
    await page.screenshot({ path: testInfo.outputPath('thread-filters.png'), scale: 'css' });
    await scroll.getByRole('scrollbar').press('End');
    await page.getByRole('button', { name: 'Filter option 20' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Open filters' })).toBeFocused();

    const invite = page.getByRole('textbox', { name: 'Invite search' });
    await invite.focus();
    const inviteHeader = page.locator('header').filter({ hasText: 'Invite people' });
    const inviteScroll = await expectFloatingNavHeader(inviteHeader, { inheritsPanelTint: true });
    // The list covers the dialog's own controls, so it is tinted nearly opaque,
    // and the option Enter picks is filled while the other rows stay clear.
    const inviteList = page.getByRole('listbox', { name: 'People' });
    expect(
      await inviteList.evaluate((element) => {
        const alpha = getComputedStyle(element).backgroundColor.match(/[/,]\s*([\d.]+)\)$/);
        return alpha ? Number(alpha[1]) : 1;
      })
    ).toBeGreaterThanOrEqual(0.9);
    const optionFill = (name: string) =>
      inviteList
        .getByRole('option', { name, exact: true })
        .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(await optionFill('Studio guest 1')).not.toBe('rgba(0, 0, 0, 0)');
    expect(await optionFill('Studio guest 2')).toBe('rgba(0, 0, 0, 0)');
    const inviteTrack = (await inviteScroll.getByRole('scrollbar').boundingBox())!;
    await page.mouse.click(
      inviteTrack.x + inviteTrack.width / 2,
      inviteTrack.y + inviteTrack.height * 0.8
    );
    await expect(invite).toBeFocused();
    expect(await inviteScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
    await expectFloatingNavHeader(inviteHeader, { inheritsPanelTint: true });
    await page.screenshot({ path: testInfo.outputPath('invite-autocomplete.png'), scale: 'css' });
    await page.keyboard.press('Escape');
    await expect(inviteHeader).toBeHidden();

    await page.getByRole('button', { name: 'Open autocomplete' }).click();
    const suggestions = page.locator('header').filter({ hasText: 'Suggestions' });
    const suggestionsScroll = await expectFloatingNavHeader(suggestions, {
      inheritsPanelTint: true,
    });
    const first = page.getByRole('button', { name: 'Suggestion 1', exact: true });
    const last = page.getByRole('button', { name: 'Suggestion 20', exact: true });
    await last.focus();
    await page.keyboard.press('ArrowDown');
    await expect(first).toBeFocused();
    const bounds = (await suggestionsScroll.getByRole('scrollbar').boundingBox())!;
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height * 0.8);
    await expect(first).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('button', { name: 'Suggestion 2', exact: true })).toBeFocused();
    await suggestionsScroll.evaluate((element) => {
      element.scrollTop = 100;
    });
    await expectFloatingNavHeader(suggestions, { inheritsPanelTint: true });
    await page.screenshot({ path: testInfo.outputPath('autocomplete.png'), scale: 'css' });
    await page.keyboard.press('Escape');
    await expect(suggestions).toBeHidden();
  });
}

test('the model button is framed like the composer buttons after it, its logo centred', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&effort=0');
  const trigger = page.getByRole('button', { name: /^Choose model / });
  const button = (await trigger.boundingBox())!;
  const attach = (await page.getByRole('button', { name: 'Attach', exact: true }).boundingBox())!;
  expect([button.width, button.height, button.y]).toEqual([attach.width, attach.height, attach.y]);
  const logo = (await trigger.locator('svg').boundingBox())!;
  expect(logo.x - button.x).toBeCloseTo(button.x + button.width - logo.x - logo.width, 1);
  expect(logo.y - button.y).toBeCloseTo(button.y + button.height - logo.y - logo.height, 1);
  // The same glass, not a bare logo.
  const background = (locator: typeof trigger) =>
    locator.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(await background(trigger)).toBe(
    await background(page.getByRole('button', { name: 'Attach', exact: true }))
  );
  // Open, it keeps the pressed tint while the pointer is over it.
  await trigger.click();
  await expect(page.getByRole('dialog', { name: 'Model for this thread' })).toBeVisible();
  await page.mouse.move(380, 10);
  const pressed = await background(trigger);
  // The menu's overlay takes the pointer, so DevTools holds the button's :hover state instead.
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('DOM.enable');
  await devtools.send('CSS.enable');
  const { root } = await devtools.send('DOM.getDocument');
  const { nodeId } = await devtools.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '[aria-haspopup="dialog"][aria-expanded="true"]',
  });
  await devtools.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
  expect(await trigger.evaluate((element) => element.matches(':hover'))).toBe(true);
  expect(await background(trigger)).toBe(pressed);
});

async function expectModelTarget(focused: Locator, action: Locator) {
  await expect(focused).toBeFocused();
  await expect(focused).toHaveAttribute(
    'aria-activedescendant',
    (await action.locator('xpath=ancestor::*[@role="row"][1]').getAttribute('id'))!
  );
  await expect(action).toBeInViewport({ ratio: 1 });
}

for (const searchShown of [true, false]) {
  test(`opening the picker ${searchShown ? 'with' : 'without'} search at 150% keeps its Enter target visible through resize @webkit`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 1200, height: 300 });
    await page.goto(
      `/e2e/fixtures/glass-surfaces.html?menus&usage${searchShown ? '' : '&short-catalog'}`
    );
    await page.locator('html').evaluate((element) => {
      element.style.fontSize = '150%';
    });
    const trigger = page.getByRole('button', { name: /^Choose model / });
    if (searchShown) await trigger.click();
    else {
      // macOS WebKit can omit buttons from the default Tab order.
      if (browserName === 'webkit') await trigger.focus();
      else await page.keyboard.press('Tab');
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Enter');
    }
    const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
    const search = dialog.getByRole('searchbox', { name: 'Search models' });
    const reset = dialog.getByRole('button', {
      name: searchShown ? /^Default helper/ : /^Agent default helper/,
    });
    if (!searchShown) await expect(search).toHaveCount(0);
    const grid = dialog.getByRole('grid', { name: 'Models' });
    const focused = searchShown ? search : grid;
    await expectModelTarget(focused, reset);
    if (searchShown) await expect(search).toBeInViewport({ ratio: 1 });
    const body = grid.locator('..');
    const height = await body.evaluate((element) => element.clientHeight);
    await page.setViewportSize({ width: 1200, height: 278 });
    await expect.poll(() => body.evaluate((element) => element.clientHeight)).toBeLessThan(height);
    await expectModelTarget(focused, reset);
    if (searchShown) await expect(search).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter');
    // The inherited default is already selected, so Enter dismisses without sending a command.
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('output')).toBeEmpty();
  });
}

test('search highlights the keyboard reset target when the current model is unknown @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 620 });
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&unknown-model');
  await page.getByRole('button', { name: 'Choose model', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
  const search = dialog.getByRole('searchbox', { name: 'Search models' });
  const reset = dialog.getByRole('button', { name: /^Use room model/ });
  const idle = dialog.getByRole('button', { name: /^Studio model 01 / });
  await expectModelTarget(search, reset);
  const idleFill = await idle.evaluate((element) => getComputedStyle(element).backgroundColor);
  await expect(reset).not.toHaveCSS('background-color', idleFill);
  await page.keyboard.press('Enter');
  await expect(page.locator('output')).toHaveText('default');
});

test('a short narrow picker restores the search and focus from row effort in RTL @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 330, height: 330 });
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&theme=silver');
  await page.locator('html').evaluate((element) => {
    element.setAttribute('dir', 'rtl');
    element.style.fontSize = '125%';
  });
  const trigger = page.getByRole('button', { name: /^Choose model / });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
  const current = dialog.getByRole('group', { name: 'Effort for Studio model 01' });
  await expect(current.getByRole('button', { name: 'Extra high', pressed: true })).toBeVisible();
  const search = dialog.getByRole('searchbox');
  await search.fill('Studio model 02');
  await expect(current).toHaveCount(0);
  await search.press('ArrowLeft');
  const levels = dialog.getByRole('radiogroup', { name: 'Effort for Studio model 02' });
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  const max = levels.getByRole('radio', { name: 'Max' });
  await max.scrollIntoViewIfNeeded();
  await expect(max).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('ArrowRight');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Studio model 02');
  await expect(page.locator('output')).toBeEmpty();
  const action = dialog.getByRole('button', { name: 'Effort for Studio model 02' });
  await action.press('Enter');
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(action).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(action).toBeFocused();
  await expect(page.locator('output')).toBeEmpty();
  await search.focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter'); // Repeat must not apply the level on the newly focused button.
  await page.keyboard.up('Enter');
  const staged = dialog.getByRole('group', { name: 'Effort for Studio model 02' });
  await expect(
    staged.getByRole('button', { name: 'Medium, default', pressed: true })
  ).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(page.locator('output')).toBeEmpty();
  await page.keyboard.press('Enter');
  await expect(page.locator('output')).toHaveText('model-2@medium');
  await expect(dialog).toBeHidden();
});

test('clicking a partially clipped Effort action opens its levels without moving the target @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 620 });
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus');
  await page.getByRole('button', { name: /^Choose model / }).click();
  const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
  const grid = dialog.getByRole('grid', { name: 'Models' });
  const action = grid.getByRole('button', { name: 'Effort for Studio model 02' });
  const row = (await action.locator('xpath=../..').boundingBox())!;
  const scroll = grid.locator('..');
  const viewport = (await scroll.boundingBox())!;
  // Clip the upper half of the row so that showing the whole row would move Effort down.
  await scroll.evaluate(
    (element, offset) => {
      element.scrollTop += offset;
    },
    row.y + row.height / 2 - viewport.y
  );
  const box = (await action.boundingBox())!;
  expect(box.y).toBeLessThan(viewport.y);
  const point = { x: box.x + box.width / 2, y: viewport.y + 3 };
  // Click where the action actually is, without Playwright first scrolling it into view.
  expect(
    await action.evaluate(
      (element, { x, y }) => element.contains(document.elementFromPoint(x, y)),
      point
    )
  ).toBe(true);
  await page.mouse.click(point.x, point.y);
  const levels = dialog.getByRole('radiogroup', { name: 'Effort for Studio model 02' });
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  await expect(page.locator('output')).toBeEmpty();
  await page.keyboard.press('Escape');
  await expect(action).toBeFocused();
});

test('a switch shows pending and rejection on the closed trigger and in the reopened picker @webkit', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&reject');
  const trigger = page.getByRole('button', { name: /^Choose model / });
  const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
  await trigger.click();
  const last = dialog.getByRole('button', { name: /^Studio model 24 / });
  await last.click();
  await expect(page.locator('output')).toHaveText('model-24');
  await expect(dialog).toBeHidden();
  await expect(trigger).toHaveAccessibleName(/Waiting for model change/);
  await expect(trigger).toHaveAttribute('aria-busy', 'true');
  await trigger.click();
  const pending = dialog.getByRole('status').filter({ hasText: 'Waiting for model change' });
  await expect(pending).toBeInViewport({ ratio: 1 });
  await expect(last).toBeDisabled();
  const box = (await trigger.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(dialog).toBeHidden();
  await page.clock.fastForward(30_000);
  await expect(trigger).toHaveAccessibleName(/The runtime refused this model/);
  await expect(trigger.locator('.tabler-icon-alert-circle')).toBeVisible();
  await trigger.click();
  await expect(dialog.getByRole('alert')).toContainText('The runtime refused this model.');
  const retry = dialog.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.click();
  await expect(page.locator('main')).toHaveAttribute('data-refreshes', '3');
});

test('a tall effort header leaves Back and the last level reachable @webkit', async ({ page }) => {
  await page.setViewportSize({ width: 330, height: 200 });
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&long-model-id');
  await page.locator('html').evaluate((element) => {
    element.style.fontSize = '150%';
  });
  await page.getByRole('button', { name: /^Choose model / }).click();
  const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
  await dialog.getByRole('button', { name: 'Effort for Studio model 02' }).click();
  const levels = dialog.getByRole('radiogroup', { name: 'Effort for Studio model 02' });
  await expect(levels.getByRole('radio', { name: 'Medium, default' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const max = levels.getByRole('radio', { name: 'Max' });
  await expect(max).toBeFocused();
  // Native focus scrolling rounds to whole pixels at the edge of the panel.
  await expect(max).toBeInViewport({ ratio: 0.98 });
  const back = dialog.getByRole('button', { name: 'Back', exact: true });
  await back.scrollIntoViewIfNeeded();
  await expect(back).toBeInViewport({ ratio: 1 });
  await back.click();
  await expect(dialog.getByRole('button', { name: 'Effort for Studio model 02' })).toBeFocused();
});

test('translated usage actions share a compact phone footer @webkit', async ({ page }) => {
  await page.setViewportSize({ width: 330, height: 620 });
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'fr'));
  await page.goto('/e2e/fixtures/glass-surfaces.html?menus&usage');
  const html = page.locator('html');
  await expect(html).toHaveAttribute('lang', 'fr');
  await html.evaluate((element) => {
    element.style.fontSize = '150%';
  });
  await page.getByRole('button', { name: /^Choose model / }).click();
  const dialog = page.getByRole('dialog');
  const usage = dialog.getByRole('button', { name: 'Toute l’utilisation et limites →' });
  const accounts = dialog.getByRole('button', { name: 'Gérer les comptes' });
  await accounts.scrollIntoViewIfNeeded();
  await expect(usage).toBeInViewport({ ratio: 1 });
  await expect(accounts).toBeInViewport({ ratio: 1 });
  await expect(usage).toHaveCSS('white-space', 'normal');
  const limitsBox = (await usage.boundingBox())!;
  const accountsBox = (await accounts.boundingBox())!;
  expect(limitsBox.x + limitsBox.width).toBeLessThanOrEqual(accountsBox.x);
  expect(Math.abs(limitsBox.y - accountsBox.y)).toBeLessThan(2);
  await accounts.click();
  await expect(dialog).toHaveCount(0);
});

test.describe('a phone window with little room above the model button', () => {
  test.use({ hasTouch: true });

  for (const height of [248, 200]) {
    test(`the current model’s segment is one tap in a ${height}px-tall viewport`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 330, height });
      await page.goto('/e2e/fixtures/glass-surfaces.html?menus&usage&theme=silver');
      await page.locator('html').evaluate((element) => {
        element.style.fontSize = '150%';
      });
      const trigger = page.getByRole('button', { name: /^Choose model / });
      await trigger.tap();
      const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
      const menu = (await dialog.boundingBox())!;
      expect(menu.y).toBeGreaterThanOrEqual(0);
      expect(menu.y + menu.height).toBeLessThanOrEqual((await trigger.boundingBox())!.y);
      const usage = dialog.getByRole('button', { name: 'All usage & limits →' });
      const accounts = dialog.getByRole('button', { name: 'Manage accounts' });
      await accounts.scrollIntoViewIfNeeded();
      await expect(accounts).toBeInViewport({ ratio: 1 });
      await expect(usage).toBeInViewport({ ratio: 1 });
      const effort = dialog.getByRole('group', { name: 'Effort for Studio model 01' });
      const low = effort.getByRole('button', { name: 'Low', exact: true });
      await low.scrollIntoViewIfNeeded();
      await expect(low).toBeInViewport({ ratio: 1 });
      const box = (await low.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await expect(page.locator('output')).toHaveText('model-1@low');
    });
  }

  test('tapping a model stages it and the next tap can choose its effort', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 364 });
    await page.goto('/e2e/fixtures/glass-surfaces.html?menus&theme=silver');
    const trigger = page.getByRole('button', { name: /^Choose model / });
    await trigger.tap();
    const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
    const search = dialog.getByRole('searchbox');
    await search.fill('Studio model 02');
    await dialog.getByRole('button', { name: /^Studio model 02 / }).tap();
    const output = page.locator('output');
    await expect(output).toBeEmpty();
    await expect(search).not.toBeFocused();
    await expect(dialog.getByRole('button', { name: /Studio model 02 .*Selected/ })).toBeVisible();
    const levels = dialog.getByRole('group', { name: 'Effort for Studio model 02' });
    await expect(
      levels.getByRole('button', { name: 'Medium, default', pressed: true })
    ).toBeVisible();
    await levels.getByRole('button', { name: 'Low', exact: true }).tap();
    await expect(output).toHaveText('model-2@low');
    await expect(dialog).toBeHidden();
  });

  test('with an error over the models, swipes reach Retry and the models', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 200 });
    await page.goto('/e2e/fixtures/glass-surfaces.html?menus&error&theme=silver');
    const trigger = page.getByRole('button', { name: /^Choose model / });
    await trigger.tap();
    const dialog = page.getByRole('dialog', { name: 'Model for this thread' });
    const viewport = (await dialog.boundingBox())!;
    const bottom = viewport.y + viewport.height;
    // The error, the current model and the alternatives scroll in the same box.
    const scrollers = await dialog.evaluate(
      (element) =>
        [element, ...element.querySelectorAll('*')].filter(
          (child) =>
            ['auto', 'scroll'].includes(getComputedStyle(child).overflowY) &&
            child.scrollHeight > child.clientHeight
        ).length
    );
    expect(scrollers).toBe(1);
    const whole = (box: { y: number; height: number } | null) =>
      !!box && box.y >= viewport.y - 1 && box.y + box.height <= bottom + 1;
    const touch = await fingersOn(page);
    // Short swipes in the scroller until the target shows whole.
    const swipeTo = async (target: Locator) => {
      await expect
        .poll(
          async () => {
            const box = await target.boundingBox();
            if (whole(box)) return true;
            const up = !box || box.y > viewport.y;
            // Chromium moves a touch on plain text to a clickable neighbour, here the backdrop.
            const from = up ? bottom - 20 : viewport.y + 20;
            const to = up ? from - 24 : from + 24;
            const x = viewport.x + viewport.width / 2;
            await touch('touchStart', [[1, x, from]]);
            for (let step = 1; step <= 3; step += 1) {
              await touch('touchMove', [[1, x, from + ((to - from) * step) / 3]]);
            }
            // The finger rests before it lifts, so the box does not glide on.
            await page.waitForTimeout(150);
            await touch('touchMove', [[1, x, to]]);
            await touch('touchEnd', []);
            return whole(await target.boundingBox());
          },
          { timeout: 30_000, intervals: [50] }
        )
        .toBe(true);
    };
    const retry = dialog.getByRole('button', { name: 'Retry' });
    await swipeTo(retry);
    const button = (await retry.boundingBox())!;
    // Opening the menu asked once; Retry asks again.
    await expect(page.locator('main')).toHaveAttribute('data-refreshes', '1');
    await page.touchscreen.tap(button.x + button.width / 2, button.y + button.height / 2);
    await expect(page.locator('main')).toHaveAttribute('data-refreshes', '2');
    const model = dialog.getByRole('button', { name: /^Studio model 01 / });
    await swipeTo(model);
    const row = (await model.boundingBox())!;
    await page.touchscreen.tap(row.x + row.width / 2, row.y + row.height / 2);
    await expect(page.locator('output')).toBeEmpty();
    // The trigger's outside press dismisses the stage back to the plain model key.
    const chip = (await trigger.boundingBox())!;
    await page.touchscreen.tap(chip.x + chip.width / 2, chip.y + chip.height / 2);
    await expect(page.locator('output')).toHaveText('model-1');
    await expect(dialog).toBeHidden();
  });
});
