import { expect, test, type Page } from '@playwright/test';
import { pressTab } from '../helpers/keyboard';

const path = '/e2e/fixtures/quiet-glass-kit.html';
const inspector = (page: Page) => page.getByRole('dialog', { name: 'Trail inspector' });
const openInspector = async (page: Page, placement: 'modal' | 'side' = 'modal') => {
  await page.getByRole('button', { name: `Open ${placement} inspector` }).click();
  await expect(inspector(page)).toBeVisible();
};

for (const phone of [false, true]) {
  test.describe(phone ? 'phone bottom sheet' : 'desktop modal', () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 820 },
      hasTouch: phone,
    });
    const backdropPress = (page: Page) =>
      phone ? page.touchscreen.tap(4, 4) : page.mouse.click(4, 4);

    test.beforeEach(async ({ page }) => {
      await page.goto(`${path}?theme=${phone ? 'midnight' : 'light'}`);
      await openInspector(page);
    });

    test('commits a title on Enter and reverts Escape without dismissing the sheet @webkit', async ({
      page,
    }) => {
      const sheet = inspector(page);
      const title = sheet.getByRole('textbox', { name: 'Trail title' });
      await title.fill('Trail meeting notes');
      await title.press('Enter');
      await expect(title).not.toBeFocused();
      await expect(title).toHaveValue('Trail meeting notes');
      await title.fill('Discard me');
      await title.press('Escape');
      await expect(title).toHaveValue('Trail meeting notes');
      await expect(sheet).toBeVisible();
    });

    test('each nested picker dismisses before the sheet on Escape and outside press @webkit', async ({
      page,
    }) => {
      for (const [role, name] of [
        ['menu', 'Stage'],
        ['menu', 'Owner'],
        ['dialog', 'Due date'],
      ] as const) {
        const button = inspector(page).getByRole('button', { name, exact: true });
        const popup = page.getByRole(role, { name, exact: true });
        await button.click();
        await expect(popup).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(popup).toBeHidden();
        await expect(inspector(page)).toBeVisible();
        await expect(button).toBeFocused();

        await button.click();
        await expect(popup).toBeVisible();
        await backdropPress(page);
        await expect(popup).toBeHidden();
        await expect(inspector(page)).toBeVisible();
      }
      await backdropPress(page);
      await expect(inspector(page)).toBeHidden();
    });

    test('moves options with the keyboard and adds and removes independent tokens @webkit', async ({
      page,
    }) => {
      const stage = inspector(page).getByRole('button', { name: 'Stage' });
      await stage.press('Enter');
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('menuitemradio', { name: /^Planned/ })).toBeFocused();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect(stage).toContainText('Done');
      const tokens = inspector(page).getByRole('group', { name: 'Trail tags' });
      await tokens.getByRole('button', { name: '+ Add' }).click();
      const research = page.getByRole('menuitemcheckbox', { name: 'Documentation' });
      await research.click();
      await expect(research).toHaveAttribute('aria-checked', 'true');
      await page.keyboard.press('Escape');
      await expect(tokens.locator('button button')).toHaveCount(0);
      await tokens.getByRole('button', { name: 'Remove Documentation' }).click();
      await expect(tokens.getByRole('button', { name: 'Remove Documentation' })).toHaveCount(0);
      await expect(tokens.getByRole('button', { name: 'Remove Research' })).toBeVisible();
    });

    test('grows picker rows to fit wrapped details without overlap @webkit', async ({ page }) => {
      await inspector(page).getByRole('button', { name: 'Stage' }).click();
      const menu = page.getByRole('menu', { name: 'Stage' });
      await expect(menu).toBeVisible();
      const rows = await menu.getByRole('menuitemradio').evaluateAll((options) =>
        options.slice(0, 2).map((option) => {
          const row = option.getBoundingClientRect();
          const text = option.firstElementChild!.getBoundingClientRect();
          return { top: row.top, bottom: row.bottom, textTop: text.top, textBottom: text.bottom };
        })
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.textTop).toBeGreaterThanOrEqual(row.top);
        expect(row.textBottom).toBeLessThanOrEqual(row.bottom);
      }
      expect(rows[0]!.textBottom).toBeLessThanOrEqual(rows[1]!.textTop);
    });

    if (phone) {
      test('focuses the BottomSheet without focusing its editable title on open @webkit', async ({
        page,
      }) => {
        const sheet = inspector(page);
        await expect(sheet).toBeFocused();
        await expect(sheet.getByRole('textbox', { name: 'Trail title' })).not.toBeFocused();
      });

      test('advances every Tab once inside a picker in the BottomSheet FocusScope @webkit', async ({
        page,
      }) => {
        await inspector(page).getByRole('button', { name: 'Owner' }).click();
        const search = page.getByRole('searchbox', { name: 'Search options' });
        const rae = page.getByRole('menuitemradio', { name: /Rae Lane/ });
        const sam = page.getByRole('menuitemradio', { name: /Sam Orchard/ });
        const clear = page.getByRole('menuitem', { name: 'Clear' });
        for (const expected of [search, rae, sam, clear, search]) {
          await pressTab(page);
          await expect(expected).toBeFocused();
        }
        await pressTab(page, true);
        await expect(clear).toBeFocused();
      });
    }
  });
}

test('sizes the modal inspector like the side dock and fits it after resize @webkit', async ({
  page,
}) => {
  const desktop = { width: 1200, height: 820 };
  const fullWidth = 480; // 30rem at the default root font size.
  await page.setViewportSize(desktop);
  await page.goto(path);
  await openInspector(page);
  const sheet = inspector(page);
  // The modal role is on the focus wrapper, not the Folds dialog surface inside it.
  const modal = sheet.locator(':scope > *').first();
  await expect.poll(async () => (await modal.boundingBox())?.width).toBe(fullWidth);

  await page.setViewportSize({ ...desktop, width: 420 });
  await expect.poll(async () => (await modal.boundingBox())?.width).toBe(388);
  await expect(modal).toBeInViewport({ ratio: 1 });

  await sheet.getByRole('button', { name: 'Close inspector' }).click();
  await expect(sheet).toBeHidden();
  await page.setViewportSize(desktop);
  await openInspector(page, 'side');
  const dock = sheet.locator('xpath=..');
  expect(await sheet.boundingBox()).toMatchObject({
    width: fullWidth,
    height: (await dock.boundingBox())!.height,
  });
});

test('scrolls to the date input and actions past wrapped presets in a short viewport @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 320 });
  await page.goto(path);
  await openInspector(page);
  await inspector(page).getByRole('button', { name: 'Due date' }).click();
  const popup = inspector(page).getByRole('dialog', { name: 'Due date' });
  const apply = popup.getByRole('button', { name: 'Apply', exact: true });
  await expect(apply).not.toBeInViewport({ ratio: 1 });

  await popup.getByRole('button', { name: 'Tomorrow after the trail walk' }).hover();
  await page.mouse.wheel(0, 600);
  await expect(popup.getByLabel('Due date')).toBeInViewport({ ratio: 1 });
  await expect(popup.getByRole('button', { name: 'Clear', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(apply).toBeInViewport({ ratio: 1 });
  await apply.click();
  await expect(popup).toBeHidden();
  await expect(inspector(page)).toBeVisible();
});

test('stacks date presets above usable calendar days with enlarged text @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 844 });
  await page.goto(path);
  await page.addStyleTag({ content: 'html { font-size: 150%; }' });
  await openInspector(page);
  await inspector(page).getByRole('button', { name: 'Due date' }).click();
  const popup = inspector(page).getByRole('dialog', { name: 'Due date' });
  const calendar = popup.getByRole('group', { name: 'Calendar' });
  const lastPreset = popup.getByRole('button', { name: 'End of the current month' });
  const days = calendar.locator('button[aria-pressed]');
  await expect(days).toHaveCount(42);

  const [popupBox, calendarBox, presetBox] = await Promise.all([
    popup.boundingBox(),
    calendar.boundingBox(),
    lastPreset.boundingBox(),
  ]);
  if (!popupBox || !calendarBox || !presetBox) throw new Error('Date picker is not laid out');
  expect(presetBox.y + presetBox.height).toBeLessThanOrEqual(calendarBox.y);
  const dayBoxes = await days.evaluateAll((buttons) =>
    buttons.map((button) => {
      const { left, right, width } = button.getBoundingClientRect();
      return { left, right, width };
    })
  );
  for (const [index, day] of dayBoxes.entries()) {
    expect(day.width).toBeGreaterThanOrEqual(28);
    expect(day.left).toBeGreaterThanOrEqual(popupBox.x);
    expect(day.right).toBeLessThanOrEqual(popupBox.x + popupBox.width);
    if (index % 7 !== 0) expect(day.left).toBeGreaterThanOrEqual(dayBoxes[index - 1]!.right);
  }
});

test('the end-docked inspector closes child pickers first, while the page stays interactive @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto(`${path}?theme=dark&dir=rtl`);
  await openInspector(page, 'side');
  const sheet = inspector(page);
  // An iframe makes the glass surface split out its blur layer and become position: relative.
  await sheet.evaluate((surface) => {
    const iframe = document.createElement('iframe');
    iframe.hidden = true;
    surface.append(iframe);
  });
  const dock = sheet.locator('xpath=..');
  await expect(sheet).toHaveCSS('position', 'relative');
  await expect(dock).toHaveCSS('position', 'fixed');
  expect((await sheet.boundingBox())?.height).toBe((await dock.boundingBox())?.height);
  expect((await sheet.boundingBox())?.x).toBeLessThan(40);
  const button = sheet.getByRole('button', { name: 'Due date' });
  const popup = page.getByRole('dialog', { name: 'Due date' });
  await button.click();
  // The nested popout overlaps the dock and must take clicks instead of the surface beneath it.
  await popup.getByRole('button', { name: 'Tomorrow after the trail walk' }).click();
  await expect(popup).toBeHidden();
  const dateText = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2030, 5, 13))
  );
  await expect(button).toContainText(dateText);
  await button.click();
  await expect(popup).toBeVisible();
  await page.mouse.click(1195, 4);
  await expect(popup).toBeHidden();
  await expect(sheet).toBeVisible();
  await button.click();
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  await expect(button).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
});
