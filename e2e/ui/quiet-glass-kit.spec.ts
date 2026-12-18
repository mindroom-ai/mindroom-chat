import { expect, test, type Locator, type Page } from '@playwright/test';
import { contrastRatio, pixelDifference, sampleScreenshot } from '../helpers/glassVisual';
import { pressTab } from '../helpers/keyboard';
import { standInVisualViewport } from '../helpers/keyboardViewport';

const path = '/e2e/fixtures/quiet-glass-kit.html';
const inspector = (page: Page) => page.getByRole('dialog', { name: 'Trail inspector' });
const openInspector = async (
  page: Page,
  placement: 'modal' | 'side' = 'modal',
  title = 'Trail inspector'
) => {
  await page.getByRole('button', { name: `Open ${placement} inspector` }).click();
  const sheet = page.getByRole('dialog', { name: title, exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
};

const fieldCases = [
  [
    'uses its full inset hit area',
    [
      ['Trail name', false, false],
      ['Board name', false, true],
      ['Trail handle', true, false],
      ['Distance', true, true],
    ],
  ],
  [
    'keeps text and mixed-direction slot insets',
    [
      ['Trail alias', true, true],
      ['Trail code', false, true, 'input'],
      ['Trail marker', true, true, 'slots'],
    ],
  ],
  [
    'keeps quiet edges flush with and without slots',
    [
      ['Quiet trail name', false, false],
      ['Quiet trail code', true, true, 'input'],
    ],
    true,
  ],
] as const;

for (const phone of [false, true]) {
  test.describe(phone ? 'phone fields' : 'desktop fields', () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 820 },
      hasTouch: phone,
    });

    test('preserves large TextField and two-row TextAreaField sizing @webkit', async ({ page }) => {
      await page.goto(`${path}?fieldSizes`);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(phone);

      const description = page.getByRole('textbox', { name: 'Description', exact: true });
      await expect(description).toHaveAttribute('rows', '2');
      const heightInRem = await description.evaluate(
        (node) =>
          node.getBoundingClientRect().height /
          parseFloat(getComputedStyle(document.documentElement).fontSize)
      );
      expect
        .soft(heightInRem, 'Two-row description height at 100% Page Zoom in rem')
        .toBeGreaterThanOrEqual(5);

      const input = page.getByRole('textbox', { name: 'Board name', exact: true });
      for (const [zoom, expectedHeight] of [
        [100, 48],
        [50, phone ? 44 : 24],
        [150, 72],
      ] as const) {
        await page.locator('html').evaluate((root, percent) => {
          root.style.fontSize = `${percent}%`;
        }, zoom);
        const height = await input.evaluate((node) => node.getBoundingClientRect().height);
        const measured = expect.soft(height, `Large TextField height at ${zoom}% Page Zoom`);
        if (phone && zoom === 50) measured.toBeGreaterThanOrEqual(expectedHeight);
        else measured.toBe(expectedHeight);
      }
    });

    for (const dir of ['ltr', 'rtl']) {
      for (const [coverage, fields, quiet] of fieldCases) {
        test(`TextField ${coverage} (${dir}) @webkit`, async ({ page }) => {
          await page.goto(`${path}?dir=${dir}`);
          expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(phone);

          for (const [name, before, after, opposite] of fields) {
            await test.step(name, async () => {
              const input = page.getByRole('textbox', { name, exact: true });
              await input.scrollIntoViewIfNeeded();
              const layout = await input.evaluate((node) => {
                const wrapper = node.parentElement!;
                const box = wrapper.getBoundingClientRect();
                const rect = node.getBoundingClientRect();
                const style = getComputedStyle(wrapper);
                const inputStyle = getComputedStyle(node);
                const { paddingLeft, paddingRight } = inputStyle;
                const rtl = style.direction === 'rtl';
                const start = (bounds: DOMRect) => (rtl ? -bounds.right : bounds.left);
                const end = (bounds: DOMRect) => (rtl ? -bounds.left : bounds.right);
                const children = [...wrapper.childNodes].map((child) => {
                  if (child instanceof Element) return child.getBoundingClientRect();
                  const range = document.createRange();
                  range.selectNodeContents(child);
                  return range.getBoundingClientRect();
                });
                // Hit-test just inside the painted wrapper, not relative to the native input.
                const y = box.top + box.height / 2;
                const point = (x: number) => ({
                  x,
                  y,
                  hit: document.elementFromPoint(x, y)?.tagName,
                });
                return {
                  dir: style.direction,
                  height: box.height,
                  blockGaps: [rect.top - box.top, box.bottom - rect.bottom],
                  startInset: start(children[0]!) - start(box),
                  endInset: end(box) - end(children.at(-1)!),
                  inputDir: inputStyle.direction,
                  slotDirs: [...wrapper.querySelectorAll('bdi')].map(
                    (slot) => getComputedStyle(slot).direction
                  ),
                  paddingInlineStart: rtl ? paddingRight : paddingLeft,
                  paddingInlineEnd: rtl ? paddingLeft : paddingRight,
                  gaps: children.slice(1).map((child, i) => start(child) - end(children[i]!)),
                  gap: parseFloat(style.columnGap),
                  start: point(rtl ? box.right - 3 : box.left + 3),
                  end: point(rtl ? box.left + 3 : box.right - 3),
                };
              });

              for (const edge of ['start', 'end'] as const) {
                if (edge === 'start' ? before : after) continue;
                const { x, y, hit } = layout[edge];
                expect.soft(hit, `${name}: ${edge} edge hit target`).toBe('INPUT');
                await input.evaluate((node) => node.blur());
                const press = () => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
                await press();
                await expect
                  .soft(input, `${name}: focus at ${edge} edge`)
                  .toBeFocused({ timeout: 1000 });
                if (!before && !after) {
                  await input.focus();
                  await press();
                  await expect
                    .soft(input, `${name}: keeps focus at ${edge} edge`)
                    .toBeFocused({ timeout: 1000 });
                }
              }

              const oppositeDir = dir === 'rtl' ? 'ltr' : 'rtl';
              expect(layout.dir).toBe(dir);
              expect(layout.inputDir).toBe(opposite === 'input' ? oppositeDir : dir);
              if (opposite === 'slots') expect(layout.slotDirs).toEqual([oppositeDir, oppositeDir]);
              expect(layout.height).toBeGreaterThanOrEqual(phone ? 44 : quiet ? 30 : 34);
              const inset = quiet ? 0 : 10;
              for (const gap of layout.blockGaps) expect(gap).toBeCloseTo(0, 1);
              expect
                .soft(layout.startInset, `${name}: start inset`)
                .toBeCloseTo(before ? inset : 0, 1);
              expect.soft(layout.endInset, `${name}: end inset`).toBeCloseTo(after ? inset : 0, 1);
              for (const gap of layout.gaps)
                expect.soft(gap, `${name}: slot gap`).toBeCloseTo(layout.gap, 1);
              expect
                .soft(layout.paddingInlineStart, `${name}: start padding`)
                .toBe(`${before ? 0 : inset}px`);
              expect
                .soft(layout.paddingInlineEnd, `${name}: end padding`)
                .toBe(`${after ? 0 : inset}px`);
            });
          }
        });
      }
    }
  });
}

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

    test('opens on the sheet without focusing its close button @webkit', async ({ page }) => {
      const sheet = inspector(page);
      const close = sheet.getByRole('button', { name: 'Close inspector' });
      await expect(sheet).toBeFocused();
      await expect(sheet).toHaveCSS('outline-style', 'none');
      await expect(close).not.toBeFocused();
      await pressTab(page);
      await expect(sheet.getByRole('textbox', { name: 'Trail title' })).toBeFocused();
      await pressTab(page);
      await expect(close).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
    });

    test('keeps the form actions on the same surface as its fields @webkit', async ({ page }) => {
      const save = inspector(page).getByRole('button', { name: 'Save changes' });
      const footer = save.locator('../..');
      await expect(footer).toHaveCSS('border-top-width', '0px');
      await expect(footer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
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

for (const { theme, dir, mode, isoValue } of [
  { theme: 'light', dir: 'ltr', mode: 'date', isoValue: '2030-06-12' },
  { theme: 'dark', dir: 'rtl', mode: 'datetime-local', isoValue: '2030-06-12T10:30' },
]) {
  test(`switches between the formatted ${mode} and native editing in ${dir} @webkit`, async ({
    page,
  }) => {
    await page.goto(`${path}?theme=${theme}&dir=${dir}${mode === 'date' ? '' : '&dueTime'}`);
    await openInspector(page);
    const trigger = inspector(page).getByRole('button', { name: 'Due date' });
    const formatted = await trigger.innerText();
    await trigger.click();
    const popup = inspector(page).getByRole('dialog', { name: 'Due date' });
    const value = popup.getByText(formatted, { exact: true });
    const native = popup.getByLabel('Due date');
    await expect(value).toBeVisible();
    await expect(value).toHaveAttribute('aria-hidden', 'true');
    await expect(value).toHaveCSS('pointer-events', 'none');
    await expect(native).toHaveAttribute('type', mode);
    await expect(native).toHaveValue(isoValue);
    await expect(native).toHaveCSS('color', 'rgba(0, 0, 0, 0)');

    await native.focus();
    await expect(native).toBeFocused();
    await expect(native).not.toHaveCSS('color', 'rgba(0, 0, 0, 0)');
    await expect(value).toBeHidden();
    await popup.getByRole('button', { name: 'Apply' }).focus();
    await expect(value).toBeVisible();
    await popup.getByRole('button', { name: 'Clear' }).click();
    await expect(trigger).toContainText('Choose a date');
    await trigger.click();
    await expect(native).toHaveValue('');
    await expect(value).toHaveCount(0);
  });
}

test('scrolls to the date input and actions past wrapped presets in a short viewport @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 320 });
  await page.goto(path);
  await openInspector(page);
  await inspector(page).getByRole('button', { name: 'Due date' }).click();
  const popup = inspector(page).getByRole('dialog', { name: 'Due date' });
  await expect(popup).toHaveCSS('border-radius', '14px');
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

const expectLongPresetToWrap = async (popup: Locator) => {
  const preset = popup.getByRole('button', { name: /^Donaudampfschifffahrtsgesellschaft/ });
  const { horizontalOverflow, lines } = await preset.evaluate((button) => {
    const list = button.parentElement!;
    const text = document.createRange();
    text.selectNodeContents(button);
    return {
      horizontalOverflow: list.scrollWidth - list.clientWidth,
      lines: text.getClientRects().length,
    };
  });
  expect(horizontalOverflow).toBe(0);
  expect(lines).toBeGreaterThan(1);
};

test('uses the wider date preset rail without shrinking desktop calendar days @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto(path);
  const sheet = await openInspector(page);
  await sheet.getByRole('button', { name: 'Due date' }).click();
  const popup = sheet.getByRole('dialog', { name: 'Due date' });
  const calendar = popup.getByRole('group', { name: 'Calendar' });
  const days = calendar.locator('button[aria-pressed]');
  await expect(popup).toHaveCSS('width', '464px');
  await expectLongPresetToWrap(popup);
  await expect(days).toHaveCount(42);
  const widths = await days.evaluateAll((buttons) =>
    buttons.map((button) => button.getBoundingClientRect().width)
  );
  expect(Math.min(...widths)).toBeGreaterThanOrEqual(30);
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
  await expectLongPresetToWrap(popup);

  const presetRail = lastPreset.locator('..');
  await expect(presetRail).toHaveAttribute('data-more-end', '');
  await lastPreset.scrollIntoViewIfNeeded();
  await expect(presetRail).toHaveAttribute('data-more-start', '');
  await expect(presetRail).not.toHaveAttribute('data-more-end', '');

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

const bounds = (target: Locator) =>
  target.evaluate((element) => {
    const { top, bottom, left, right, height, width } = element.getBoundingClientRect();
    return { top, bottom, left, right, height, width };
  });

for (const phone of [false, true]) {
  test.describe(phone ? 'phone confirmation' : 'desktop confirmation', () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 820 },
      hasTouch: phone,
      reducedMotion: 'reduce',
    });

    test('stacks full-width actions in focus order with room for the focus ring @webkit', async ({
      page,
    }) => {
      await page.goto(`${path}?theme=midnight&showSpinner`);
      const trigger = page.getByRole('button', { name: 'Archive trail' });
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'Archive this trail?' });
      const archive = dialog.getByRole('button', { name: 'Archive', exact: true });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await expect(dialog).toBeFocused();
      await expect(dialog).toHaveCSS('outline-style', 'none');
      await expect(cancel).not.toBeFocused();
      await expect(archive).toHaveCSS('background-color', 'rgb(160, 39, 63)');
      await expect(archive).toHaveCSS('color', 'rgb(255, 255, 255)');
      await expect(archive.locator('svg path').last()).toHaveCSS('fill', 'rgb(255, 255, 255)');
      await expect(dialog.getByRole('button')).toHaveText(['Archive', 'Cancel']);

      const [top, bottom] = await Promise.all([bounds(archive), bounds(cancel)]);
      expect(bottom.top - top.bottom).toBeCloseTo(8);
      expect(top.left).toBeCloseTo(bottom.left, 0);
      expect(top.width).toBeCloseTo(bottom.width, 0);
      if (!phone) {
        expect(top.height).toBeGreaterThanOrEqual(36);
        expect(bottom.height).toBeGreaterThanOrEqual(36);
      }
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
      await pressTab(page);
      await expect(archive).toBeFocused();
      await pressTab(page);
      await expect(cancel).toBeFocused();

      const body = cancel.locator('xpath=../..');
      await expect(body).toHaveCSS('overflow-y', 'auto');
      for (const fontSize of ['16px', '8px']) {
        await page.evaluate((size) => {
          document.documentElement.style.fontSize = size;
        }, fontSize);
        await expect(cancel).toHaveCSS('box-shadow', /0px 0px 0px 4px/);
        const [button, clip] = await Promise.all([bounds(cancel), bounds(body)]);
        const clearance = {
          top: button.top - clip.top,
          bottom: clip.bottom - button.bottom,
          left: button.left - clip.left,
          right: clip.right - button.right,
        };
        for (const [side, distance] of Object.entries(clearance)) {
          expect(distance, `${fontSize} ${side} clearance`).toBeGreaterThanOrEqual(4);
        }
      }

      await page.keyboard.press('Enter');
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    });

    test('only stretches a single acknowledgment button on touch @webkit', async ({ page }) => {
      await page.goto(path);
      await page.getByRole('button', { name: 'Preview acknowledgment' }).click();
      const dialog = page.getByRole('dialog', { name: 'Trail report ready' });
      await expect(dialog).toBeFocused();
      const ok = dialog.getByRole('button', { name: 'OK' });
      const [action, row] = await Promise.all([bounds(ok), bounds(ok.locator('..'))]);
      expect(action.right).toBeCloseTo(row.right);
      if (phone) expect(action.width).toBeCloseTo(row.width);
      else {
        expect(action.width).toBeGreaterThanOrEqual(96);
        expect(action.width).toBeLessThan(row.width);
      }
      await pressTab(page);
      await expect(ok).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeHidden();
    });
  });
}

test('sizes the picker from its live trigger and fades only overflowing scroll edges @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto(path);
  const trigger = page.getByRole('button', { name: 'Survey route', exact: true });
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Survey route' });
  const rows = menu.getByRole('menuitemradio').first().locator('..');
  const expectWidth = () =>
    expect
      .poll(async () => Math.abs((await bounds(menu)).width - (await bounds(trigger)).width))
      .toBeLessThan(1);
  await expectWidth();
  await page.setViewportSize({ width: 390, height: 820 });
  await expectWidth();
  expect((await bounds(menu)).width).toBeLessThanOrEqual(390 - 32);
  await expect(rows).toHaveAttribute('data-more-end', '');
  await expect(rows).not.toHaveAttribute('data-more-start');
  await expect(rows).toHaveCSS('mask-image', /linear-gradient/);
  await rows.evaluate((element) => {
    element.scrollTop = 200;
  });
  await expect(rows).toHaveAttribute('data-more-start', '');
  await expect(rows).toHaveAttribute('data-more-end', '');
  await rows.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(rows).toHaveAttribute('data-more-start', '');
  await expect(rows).not.toHaveAttribute('data-more-end');
  await menu.getByRole('searchbox').fill('route 35');
  await expect(menu.getByRole('menuitemradio')).toHaveCount(1);
  await expect(rows).toHaveCSS('mask-image', 'none');
  await menu.getByRole('menuitemradio', { name: 'Survey route 35' }).click();
  await expect(trigger).toHaveText('Survey route 35');
});

const backgroundAlpha = (surface: Locator) =>
  surface.evaluate((element) => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    context.fillStyle = getComputedStyle(element).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    return context.getImageData(0, 0, 1, 1).data[3]! / 255;
  });

for (const theme of ['light', 'solarizedLight', 'midnight', 'nord']) {
  test(`keeps dense text from bleeding into phone sheets and pickers in ${theme} @webkit`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      reducedMotion: 'reduce',
    });
    try {
      const page = await context.newPage();
      await page.goto(`${path}?theme=${theme}&denseBackdrop`);
      const sheet = await openInspector(page);
      const surface = sheet.locator(':scope > div').first();
      const alpha = theme === 'light' || theme === 'solarizedLight' ? 0.95 : 0.92;
      for (const panel of [surface, sheet.getByRole('menu', { name: 'Owner' })]) {
        if (panel !== surface)
          await sheet.getByRole('button', { name: 'Owner', exact: true }).click();
        await expect
          .poll(() =>
            panel.evaluate((element) =>
              [
                getComputedStyle(element).backdropFilter,
                getComputedStyle(element, '::after').backdropFilter,
              ].join(' ')
            )
          )
          .toMatch(/(?:blur|url)\(/);
        expect(await backgroundAlpha(panel)).toBeCloseTo(alpha, 2);
        expect(
          await panel.evaluate((element) => getComputedStyle(element, '::before').padding)
        ).toBe('1px');
      }
      // A ghost trigger is much narrower than the picker but the choices still have room.
      expect(
        (await bounds(sheet.getByRole('menu', { name: 'Owner' }))).width
      ).toBeGreaterThanOrEqual(192);
    } finally {
      await context.close();
    }
  });
}

test('keeps RTL counters and English punctuation isolated on a narrow viewport @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 820 });
  await page.goto(`${path}?dir=rtl&localizedCount`);
  const description = page.getByRole('textbox', { name: 'Description' });
  await expect(description).toHaveCSS('resize', 'none');
  const count = page.getByText('52 / 42', { exact: true });
  const suffix = page.getByText('.net', { exact: true });
  await expect(suffix).toHaveCount(2);
  const hint = page.getByText('Shown on the trail card.', { exact: true });
  const error = page.getByRole('alert').locator('bdi');
  for (const inline of [
    count,
    ...(await suffix.all()),
    page.getByText('km', { exact: true }),
    hint,
    error,
  ]) {
    await expect(inline).toHaveCSS('direction', 'ltr');
    await expect(inline).toHaveCSS('unicode-bidi', 'isolate');
  }
  const localizedCount = page.getByText(/حرفًا$/);
  await expect(localizedCount).toHaveCSS('unicode-bidi', 'isolate');
  const leftToRight = await localizedCount.evaluate(
    (counter, parts) => {
      const text = counter.firstChild as Text;
      const range = document.createRange();
      return parts
        .map((part) => {
          const start = text.data.indexOf(part);
          range.setStart(text, start);
          range.setEnd(text, start + part.length);
          return { part, left: range.getBoundingClientRect().left };
        })
        .sort((a, b) => a.left - b.left)
        .map(({ part }) => part);
    },
    ['12', '200', 'حرفًا']
  );
  expect(leftToRight).toEqual(['حرفًا', '200', '12']);
  await expect(localizedCount).toHaveCSS('direction', 'rtl');
  const prefixes = page.getByText('@', { exact: true });
  await expect(prefixes).toHaveCount(3);
  for (const prefix of await prefixes.all())
    await expect(prefix).toHaveCSS('unicode-bidi', 'isolate');
  for (const feedback of [hint, error]) {
    const aligned = await feedback.evaluate((inline) =>
      Math.abs(
        inline.getBoundingClientRect().right - inline.parentElement!.getBoundingClientRect().right
      )
    );
    expect(aligned).toBeLessThan(1);
  }
  const meetAt = page.getByLabel('Meet at', { exact: true });
  await expect(meetAt).toHaveCSS('text-align', 'right');
  await meetAt.fill('2030-06-18T16:30');
  await expect(meetAt).toHaveValue('2030-06-18T16:30');
});

test('keeps dark tag actions legible and choice controls operable @webkit', async ({ page }) => {
  await page.goto(`${path}?theme=nord`);
  const checkbox = page.getByRole('checkbox', { name: 'Share the trail map' });
  await expect(checkbox).toBeChecked();
  await checkbox.uncheck();
  await expect(checkbox).not.toBeChecked();
  const radios = page.getByRole('radio');
  await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
  await radios.first().focus();
  await page.keyboard.press('ArrowUp');
  await expect(radios.last()).toBeFocused();
  await expect(radios.last()).toHaveAttribute('aria-checked', 'true');
  await expect(radios.first()).toHaveAttribute('tabindex', '-1');
  const remove = page.getByRole('button', { name: 'Remove Field notes tag' });
  const chip = remove.locator('..');
  const alpha = await backgroundAlpha(chip);
  expect(alpha).toBeCloseTo(0.42, 2);
  await expect(remove).toHaveCSS(
    'color',
    await chip.evaluate((element) => getComputedStyle(element).color)
  );
  await remove.click();
  await expect(chip).toHaveCount(0);
});

test.describe('phone choices', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2 });

  test('paints legible native checkbox states @webkit', async ({ page, browserName }) => {
    await page.goto(`${path}?choiceSample&theme=dark`);
    const checkbox = page.getByRole('checkbox', { name: 'Share the trail map' });
    await expect(checkbox).not.toBeChecked();
    await checkbox.evaluate((input) => {
      // Recreate the dialog paint and put the sample at a fractional origin.
      Object.assign(input.closest('form')!.style, {
        backgroundColor: '#313134',
        padding: '8.25px',
      });
    });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await checkbox.scrollIntoViewIfNeeded();
    const { x, y, middle } = await checkbox.evaluate((input) => {
      const box = input.getBoundingClientRect();
      return {
        x: box.left + window.scrollX + box.width / 2,
        y: box.top + window.scrollY,
        middle: box.height / 2,
      };
    });
    // At 2x, the straight edge has a fully covered row even when two CSS rows straddle it.
    const edges = await sampleScreenshot(
      page,
      [-2, -1, 0, 1, 2].flatMap((dx) =>
        [-2, -0.5, 0, 0.5, 1].map((dy) => ({ x: x + dx, y: y + dy }))
      ),
      'device'
    );
    const ratios = Array.from({ length: 5 }, (_, line) => {
      const [surface, ...stroke] = edges.slice(line * 5, line * 5 + 5);
      return Math.max(...stroke.map((pixel) => contrastRatio(pixel, surface!)));
    }).sort((a, b) => a - b);
    expect(ratios[2], 'unchecked edge against the adjacent surface').toBeGreaterThanOrEqual(3);

    const expectMark = async (mixed: boolean) => {
      const patch = Array.from({ length: 15 * 15 }, (_, index) => ({
        x: x + (index % 15) - 7,
        y: y + middle + Math.floor(index / 15) - 7,
      }));
      const pixels = await sampleScreenshot(page, patch, 'device');
      // The fill is the dominant paint well inside the border, not the unchecked background.
      const counts = new Map<string, number>();
      for (const pixel of pixels) counts.set(pixel.join(), (counts.get(pixel.join()) ?? 0) + 1);
      const fill = pixels.reduce((a, b) =>
        counts.get(a.join())! >= counts.get(b.join())! ? a : b
      );
      const mark = patch.filter((_, index) => contrastRatio(pixels[index]!, fill) >= 3);
      expect(mark.length, `${mixed ? 'dash' : 'check'} pixels at 3:1 against fill`).toBeGreaterThan(
        pixels.length / 12
      );
      const rows = mark.map((point) => point.y);
      expect(Math.max(...rows) - Math.min(...rows) < 5, 'only the mixed mark is flat').toBe(mixed);
    };
    await checkbox.press('Space');
    await expect(checkbox).toBeChecked();
    await expectMark(false);
    await checkbox.evaluate((input: HTMLInputElement) => {
      input.indeterminate = true;
    });
    await expect(checkbox).toHaveJSProperty('checked', true);
    await expectMark(true);
    await checkbox.press('Space');
    await expect(checkbox).toHaveJSProperty('indeterminate', false);
    await expect(checkbox).not.toBeChecked();

    if (browserName === 'chromium') {
      await page.emulateMedia({ forcedColors: 'active' });
      await expect(checkbox).toHaveCSS('appearance', 'auto');
      await checkbox.press('Space');
      await expect(checkbox).toBeChecked();
    }
  });
});

test('aligns the sort trigger with its toolbar buttons and changes the order @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await page.goto(path);
  const trigger = page.getByRole('button', { name: /^(Latest|Oldest) changes$/ });
  await expect(trigger).toHaveText('Latest changes');
  const { top, height } = await bounds(trigger);
  for (const name of ['Open modal inspector', 'Open side inspector', 'Archive trail']) {
    expect(await bounds(page.getByRole('button', { name, exact: true }))).toMatchObject({
      top,
      height,
    });
  }

  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Sort order' });
  await expect(menu).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await menu.getByRole('menuitemradio', { name: /^Oldest changes/ }).click();
  await expect(menu).toBeHidden();
  await expect(trigger).toHaveText('Oldest changes');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('gives bare chip labels size-specific typography that scales with chip height @webkit', async ({
  page,
}) => {
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Chip samples' })).toBeVisible();
  const chips = [
    { chip: page.getByRole('button', { name: 'Trail filter' }), font: 12, line: 16, height: 24 },
    { chip: page.getByRole('button', { name: 'Large filter' }), font: 14, line: 18, height: 32 },
  ];
  for (const { chip, font, line, height } of chips) {
    await expect(chip).toHaveCSS('font-size', `${font}px`);
    await expect(chip).toHaveCSS('line-height', `${line}px`);
    await expect(chip).toHaveCSS('font-weight', '500');
    await expect(chip).toHaveCSS('white-space', 'nowrap');
    await expect(chip).toHaveCSS('height', `${height}px`);
  }
  const explicitLabel = page.getByRole('button', { name: 'Export GPX' }).getByText('Export GPX');
  await expect(explicitLabel).toHaveCSS('font-size', '12px');
  await expect(explicitLabel).toHaveCSS('line-height', '16px');
  await expect(explicitLabel).toHaveCSS('font-weight', '500');

  await page.evaluate(() => {
    document.documentElement.style.fontSize = '150%';
  });
  for (const { chip, font, height } of chips) {
    await expect(chip).toHaveCSS('font-size', `${font * 1.5}px`);
    await expect(chip).toHaveCSS('height', `${height * 1.5}px`);
  }
});

test.describe('floating phone inspector', () => {
  const width = 390;
  const height = 844;
  test.use({ viewport: { width, height }, hasTouch: true });

  const openPhoneInspector = async (page: Page) => {
    const sheet = await openInspector(page);
    // The dialog role is on the focus wrapper. Folds animates the modal inside it.
    const modal = sheet.locator(':scope > div').first();
    await modal.evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished))
    );
    return { sheet, modal };
  };

  test('fits a short form in a rounded card with dismissable gutters @webkit', async ({ page }) => {
    await page.goto(path);
    const { sheet, modal } = await openPhoneInspector(page);
    const card = await bounds(sheet);
    expect(await bounds(modal)).toEqual(card);
    expect(card.left).toBeGreaterThanOrEqual(10);
    expect(card.right).toBeLessThanOrEqual(width - 10);
    expect(card.bottom).toBeLessThanOrEqual(height - 10);
    expect(Math.abs(card.left - (width - card.right))).toBeLessThanOrEqual(1);
    expect(card.height).toBeLessThan(Math.min(700, height * 0.85));
    await expect(modal).toHaveCSS('transform', 'none');
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      await expect(modal).toHaveCSS(`border-${corner}-radius`, '20px');
    }
    const hint = await bounds(sheet.getByText('Shown on the trail card.', { exact: true }));
    const save = await bounds(sheet.getByRole('button', { name: 'Save changes' }));
    expect(save.top - hint.bottom).toBeGreaterThan(0);
    expect(save.top - hint.bottom).toBeLessThan(50);

    const y = card.top + card.height / 2;
    const gutters = [
      [5, y],
      [width - 5, y],
      [width / 2, height - 5],
    ] as const;
    for (const [index, [x, tapY]] of gutters.entries()) {
      if (index !== 0) await openPhoneInspector(page);
      await page.touchscreen.tap(x, tapY);
      await expect(sheet, `Dismisses on a tap at (${x}, ${tapY})`).toBeHidden();
    }
  });

  test('applies a date preset tapped above the card without dismissing the sheet @webkit', async ({
    page,
  }) => {
    await page.goto(path);
    const { sheet } = await openPhoneInspector(page);
    const due = sheet.getByRole('button', { name: 'Due date', exact: true });
    await due.tap();
    const popup = sheet.getByRole('dialog', { name: 'Due date', exact: true });
    const preset = popup.getByRole('button', { name: 'Tomorrow after the trail walk' });
    await expect(preset).toBeVisible();
    expect((await bounds(preset)).bottom).toBeLessThanOrEqual((await bounds(sheet)).top);
    await preset.tap();
    await expect(popup).toBeHidden();
    await expect(sheet).toBeVisible();
    await expect(due).toContainText('Jun 13, 2030');
  });

  test('caps a long form and scrolls its fields between pinned chrome @webkit', async ({
    page,
  }) => {
    await page.goto(`${path}?longForm`);
    const { sheet } = await openPhoneInspector(page);
    const card = await bounds(sheet);
    expect(card.height).toBeLessThanOrEqual(700);
    expect(card.bottom).toBe(height - 10);

    const header = sheet.locator('header');
    const scroll = sheet.locator('[data-y-scrollbar-width]');
    const notes = sheet.getByRole('textbox', { name: 'Notes' });
    const save = sheet.getByRole('button', { name: 'Save changes' });
    const actions = await bounds(save);
    const viewport = await bounds(scroll);
    expect(actions.top).toBeGreaterThan(viewport.bottom);
    expect(card.bottom - actions.bottom).toBeLessThanOrEqual(18);
    expect((await bounds(notes)).top).toBeGreaterThanOrEqual(viewport.bottom + 24);
    await scroll.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect((await bounds(notes)).bottom).toBeLessThanOrEqual(viewport.bottom);
    expect((await bounds(header)).top).toBe(viewport.top);
    expect(await bounds(save)).toEqual(actions);
  });

  for (const theme of ['light', 'dark', 'midnight']) {
    test(`paints a four-sided rim in ${theme} @webkit`, async ({ page, browserName }) => {
      await page.goto(`${path}?theme=${theme}`);
      const { modal } = await openPhoneInspector(page);
      const { top, bottom, left, right } = await bounds(modal);
      const x = (left + right) / 2;
      // At mid-height we sample the side tint, not its transition from the top highlight.
      const y = (top + bottom) / 2;
      const expectPaintedEdges = async (inset: number) => {
        const edges = [
          [
            { x, y: top + inset },
            { x, y: top + 5 },
          ],
          [
            { x: right - 1 - inset, y },
            { x: right - 5, y },
          ],
          [
            { x, y: bottom - 1 - inset },
            { x, y: bottom - 5 },
          ],
          [
            { x: left + inset, y },
            { x: left + 5, y },
          ],
        ];
        const pixels = await sampleScreenshot(page, edges.flat());
        for (const [index, edge] of ['top', 'right', 'bottom', 'left'].entries()) {
          expect(
            pixelDifference(pixels[index * 2]!, pixels[index * 2 + 1]!),
            `${edge} rim`
          ).toBeGreaterThan(9);
        }
      };
      // The specular rim is just inside the normal border; only the border paints in opaque mode.
      expect(await modal.evaluate((element) => getComputedStyle(element, '::before').padding)).toBe(
        '1px'
      );
      await expectPaintedEdges(1);
      const expectOpaque = async () => {
        await expect(modal).toHaveCSS('backdrop-filter', 'none');
        expect(
          await modal.evaluate((element) => getComputedStyle(element, '::before').display)
        ).toBe('none');
        await expectPaintedEdges(0);
      };
      await page.emulateMedia({ contrast: 'more' });
      await expectOpaque();
      if (browserName === 'chromium') {
        await page.emulateMedia({ contrast: null });
        const devtools = await page.context().newCDPSession(page);
        await devtools.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
        });
        await expectOpaque();
      }
    });
  }
});

const keyboardViewport = async (page: Page, height: number, top: number, eventName = 'resize') => {
  const root = page.locator('html');
  await page.evaluate(
    ([height, top, eventName]) => window.__setKeyboardViewport!(height, top, eventName),
    [height, top, eventName] as const
  );
  await expect(root).toHaveCSS('--app-height', `${height}px`);
  await expect(root).toHaveCSS('--app-viewport-offset-top', `${top}px`);
};

test('edits and clears a date and time with the keyboard in RTL @webkit', async ({ page }) => {
  await page.goto(`${path}?theme=midnight&dir=rtl`);
  const trigger = page.getByRole('button', { name: 'Follow up at' });
  const picker = page.getByRole('dialog', { name: 'Follow up at' });
  const time = picker.getByRole('textbox', { name: 'Time' });
  await trigger.press('Enter');
  await expect(picker).toBeFocused();
  await expect(picker).toHaveCSS('direction', 'rtl');
  await expect(time).toHaveCSS('direction', 'ltr');
  await expect(time).toHaveAttribute('inputmode', 'numeric');
  await time.fill('17');
  const selected = picker.getByRole('button', { name: 'June 12, 2030' });
  await selected.press('ArrowLeft');
  const nextDay = picker.getByRole('button', { name: 'June 13, 2030' });
  await expect(nextDay).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(time).toHaveValue('17');
  await time.press('Enter');
  await expect(picker.getByRole('alert')).toContainText('HH:mm');
  await time.fill('1740');
  await time.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText(/Jun 13, 2030.*5:40/);
  await trigger.press('Enter');
  await expect(time).toHaveValue('17:40');
  await time.fill('10');
  await picker.getByRole('button', { name: 'Cancel' }).click();
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await expect(time).toHaveValue('17:40');
  await picker.getByRole('button', { name: 'Clear' }).click();
  await expect(trigger).toContainText('Choose a date and time');
});

test.describe('phone with a keyboard-panned visual viewport', () => {
  test.use({ viewport: { width: 390, height: 793 }, hasTouch: true });

  test('keeps typed time usable on a narrow keyboard viewport @webkit', async ({
    context,
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await standInVisualViewport(context);
    await page.goto(`${path}?dir=rtl&theme=midnight`);
    const trigger = page.getByRole('button', { name: 'Follow up at' });
    await trigger.tap();
    const picker = page.getByRole('dialog', { name: 'Follow up at' });
    const time = picker.getByRole('textbox', { name: 'Time' });
    await time.focus();
    await keyboardViewport(page, 270, 200);
    await expect(async () => {
      const [field, panel] = await Promise.all([bounds(time), bounds(picker)]);
      expect(field.top).toBeGreaterThanOrEqual(Math.max(200, panel.top));
      expect(field.bottom).toBeLessThanOrEqual(Math.min(470, panel.bottom));
      expect(panel.left).toBeGreaterThanOrEqual(0);
      expect(panel.right).toBeLessThanOrEqual(320);
    }).toPass({ timeout: 5000 });
    await expect(time).toBeFocused();
    await time.fill('0630');
    await time.press('Enter');
    await expect(picker).toBeHidden();
    await expect(trigger).toContainText('6:30');
  });

  for (const form of ['short', 'long']) {
    test(`keeps the ${form} form header, focused notes and pinned footer above the keyboard @webkit`, async ({
      context,
      page,
    }) => {
      await standInVisualViewport(context);
      await page.goto(form === 'long' ? `${path}?longForm` : path);
      // A large top inset makes the available space, not the 85% cap, limit the long form.
      const topInset = 64;
      await page.addStyleTag({ content: `:root { --app-inset-top: ${topInset}px; }` });
      const sheet = await openInspector(page);
      const notes = sheet.getByRole('textbox', { name: 'Notes' });
      const save = sheet.getByRole('button', { name: 'Save changes' });
      const header = sheet.locator('header');
      const scroller = sheet.locator('[data-y-scrollbar-width]').filter({
        has: page.getByRole('textbox', { name: 'Notes' }),
      });
      await notes.focus();

      for (const top of [0, 170, 336]) {
        await keyboardViewport(page, 457, top, top === 0 ? 'resize' : 'scroll');
        await expect(notes).toBeFocused();
        await expect(async () => {
          const [dialog, titleBar, field, footer, viewport] = await Promise.all([
            bounds(sheet),
            bounds(header),
            bounds(notes),
            bounds(save),
            bounds(scroller),
          ]);
          expect(dialog.top).toBeGreaterThanOrEqual(top + topInset + 12);
          expect(dialog.bottom).toBeLessThanOrEqual(top + 457 - 10);
          for (const control of [titleBar, field, footer]) {
            expect(control.top).toBeGreaterThan(top);
            expect(control.bottom).toBeLessThan(top + 457);
          }
          expect(field.top).toBeGreaterThanOrEqual(titleBar.bottom);
          expect(field.bottom).toBeLessThanOrEqual(viewport.bottom);
          expect(field.bottom).toBeLessThan(footer.top);
        }).toPass({ timeout: 5000 });
      }

      await notes.blur();
      await page.evaluate(() => window.__setKeyboardViewport!(793, 0, 'resize'));
      await expect.poll(async () => (await bounds(sheet)).bottom).toBe(783);
      await expect(page.locator('html')).toHaveCSS('--app-height', '');
      await expect(page.locator('html')).toHaveCSS('--app-viewport-offset-top', '');

      await notes.focus();
      await keyboardViewport(page, 457, 0);
      await expect.poll(async () => (await bounds(save)).bottom).toBeLessThan(457);
      await save.tap();
      await expect(sheet).toBeHidden();
    });
  }
});

const longTitle =
  'mindroom-ai/extremely-long-unbroken-repository-name-without-any-spaces-for-narrow-sheet-overflow-check';

for (const [width, height, placement] of [
  [320, 700, 'modal'],
  [390, 844, 'modal'],
  [800, 700, 'modal'],
  [800, 700, 'side'],
] as const) {
  test(`truncates a long default title at ${width}x${height} (${placement}) in LTR and RTL @webkit`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    for (const dir of ['ltr', 'rtl']) {
      await page.goto(`${path}?title=${encodeURIComponent(longTitle)}&dir=${dir}`);
      const sheet = await openInspector(page, placement, longTitle);
      await expect(sheet).toHaveAccessibleName(longTitle);
      const heading = sheet.getByRole('heading', { name: longTitle });
      const close = sheet.getByRole('button', { name: 'Close inspector' });
      await expect(heading).toHaveCSS('text-overflow', 'ellipsis');
      await expect(heading).toHaveCSS('white-space', 'nowrap');
      expect(await heading.evaluate((text) => text.scrollWidth > text.clientWidth)).toBe(true);
      const dialog = await bounds(sheet);
      const button = await bounds(close);
      const text = await bounds(heading);
      expect(button.left).toBeGreaterThan(dialog.left);
      expect(button.right).toBeLessThan(dialog.right);
      const gap = dir === 'rtl' ? text.left - button.right : button.left - text.right;
      expect(gap).toBeGreaterThan(0);
      expect((await bounds(sheet.locator('header'))).height).toBeLessThanOrEqual(64);
    }
  });
}

for (const placement of ['modal', 'side'] as const) {
  test(`keeps focused notes and the footer visible in the keyboard-panned tablet ${placement} inspector @webkit`, async ({
    context,
    page,
  }) => {
    await page.setViewportSize({ width: 820, height: 900 });
    await standInVisualViewport(context);
    await page.goto(`${path}?longForm`);
    const sheet = await openInspector(page, placement);
    const notes = sheet.getByRole('textbox', { name: 'Notes' });
    await expect(notes).toBeInViewport({ ratio: 1 });
    await notes.focus();
    await keyboardViewport(page, 480, 120);
    await expect(notes).toBeFocused();
    await expect(notes).toBeInViewport({ ratio: 1 });
    const dialog = await bounds(sheet);
    const save = await bounds(sheet.getByRole('button', { name: 'Save changes' }));
    const field = await bounds(notes);
    expect(dialog.top).toBeGreaterThanOrEqual(120);
    expect(dialog.bottom).toBeLessThanOrEqual(600);
    expect(save.top).toBeGreaterThan(120);
    expect(save.bottom).toBeLessThan(600);
    expect(field.top).toBeGreaterThan(120);
    expect(field.bottom).toBeLessThan(save.top);
  });
}
