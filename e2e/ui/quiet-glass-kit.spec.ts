import { expect, test, type Locator, type Page } from '@playwright/test';
import { PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';
import { pixelDifference, sampleScreenshot } from '../helpers/glassVisual';
import { expectNoCompetingHits, measureHitAreas } from '../helpers/hitAreas';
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

const bounds = (target: Locator) =>
  target.evaluate((element) => {
    const { top, bottom, left, right, height, width } = element.getBoundingClientRect();
    return { top, bottom, left, right, height, width };
  });

// Unlike measureHitAreas, do not excuse a clipped target at a scroll boundary.
const expectFullBlockHits = async (buttons: Locator) => {
  for (const button of await buttons.all()) {
    const { label, height, hits } = await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const hitHeight = parseFloat(getComputedStyle(node, '::after').height);
      const hits = [-21, 21].map((offset) => {
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2 + offset
        );
        return node.contains(hit);
      });
      return {
        label: node.getAttribute('aria-label') ?? node.textContent,
        height: hitHeight,
        hits,
      };
    });
    expect(height, `hit layer for ${label}`).toBeGreaterThanOrEqual(44);
    expect(hits).toEqual([true, true]);
  }
};

const openDueDate = async (page: Page) => {
  await inspector(page).getByRole('button', { name: 'Due date' }).click();
  const popup = inspector(page).getByRole('dialog', { name: 'Due date' });
  await expect(popup).toBeVisible();
  return popup;
};

for (const phone of [false, true]) {
  test.describe(phone ? 'phone buttons' : 'desktop buttons', () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 820 },
      hasTouch: phone,
      reducedMotion: 'reduce',
    });

    test('keeps KitButton proportions and gives phone actions full-size hit targets @webkit', async ({
      page,
    }) => {
      await page.goto(path);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(phone);
      const small = page.getByRole('button', { name: 'Preview trail' });
      await expect(small).toHaveCSS('height', phone ? '32px' : '28px');
      await expect(small).toHaveCSS('padding-inline-start', phone ? '12px' : '10px');
      if (phone) {
        await small.scrollIntoViewIfNeeded();
        expect(await small.evaluate((button) => getComputedStyle(button, '::after').height)).toBe(
          '44px'
        );
        expect(await measureHitAreas(page, small)).toEqual({ checked: 1, misses: [] });
      }

      const sheet = await openInspector(page);
      const inline = sheet.getByRole('button', { name: /^(Cancel|Save changes)$/ });
      await expect(inline.first()).toHaveCSS('height', phone ? '36px' : '32px');
      await expect(inline.first()).toHaveCSS('padding-inline-start', phone ? '16px' : '13px');
      if (phone) {
        expect(await measureHitAreas(page, inline)).toEqual({ checked: 2, misses: [] });
        await expectNoCompetingHits(inline);
      }

      if (phone) {
        const date = await openDueDate(page);
        const months = date.getByRole('button', { name: /^(Previous|Next) month$/ });
        await months.first().scrollIntoViewIfNeeded();
        expect(await measureHitAreas(page, months)).toEqual({ checked: 2, misses: [] });
        await expectNoCompetingHits(months);
      }
    });

    if (phone) {
      test('clear and apply share one row with full hit targets @webkit', async ({ page }) => {
        await page.goto(path);
        await openInspector(page);
        const date = await openDueDate(page);
        const clear = date.getByRole('button', { name: 'Clear', exact: true });
        const apply = date.getByRole('button', { name: 'Apply', exact: true });
        await apply.scrollIntoViewIfNeeded();
        const first = await bounds(clear);
        const second = await bounds(apply);
        expect(first.top).toBe(second.top);
        expect(second.left - first.right).toBe(8);
        const actions = clear.or(apply);
        expect(await measureHitAreas(page, actions)).toEqual({ checked: 2, misses: [] });
        await expectFullBlockHits(actions);
        await expectNoCompetingHits(actions);
      });

      test('wrapped small dialog actions have room for their full hit targets @webkit', async ({
        page,
      }) => {
        await page.goto(`${path}?wrappedActions`);
        await page.getByRole('button', { name: 'Archive trail' }).click();
        const dialog = page.getByRole('dialog', { name: 'Archive this trail?' });
        const archive = dialog.getByRole('button', { name: 'Archive', exact: true });
        const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
        await cancel.scrollIntoViewIfNeeded();
        const actions = archive.or(cancel);
        expect(await measureHitAreas(page, actions)).toEqual({ checked: 2, misses: [] });
        await expectFullBlockHits(actions);
        await expectNoCompetingHits(actions);
        expect((await bounds(cancel)).top - (await bounds(archive)).bottom).toBe(12);
      });

      const openTouchFamilies = async (page: Page) => {
        await page.route('**/_matrix/client/versions', (route) =>
          route.fulfill({ json: { versions: ['v1.12'] } })
        );
        await page.goto(`${path}?touchFamilies`);
      };

      test('keeps wrapped AI edit actions full-height without overlapping @webkit', async ({
        page,
      }) => {
        await openTouchFamilies(page);
        const edit = page.getByRole('group', { name: 'AI edit' });
        const buttons = edit.getByRole('button');
        await expect(buttons).toHaveCount(9);
        await expectFullBlockHits(buttons);
        await expectNoCompetingHits(buttons);
        await page.locator('html').evaluate((root, zoom) => {
          root.style.fontSize = `${zoom}%`;
        }, PAGE_ZOOM_MIN);
        await expectNoCompetingHits(buttons);
      });

      test('keeps stacked keep-duration options full-height without overlapping @webkit', async ({
        page,
      }) => {
        await openTouchFamilies(page);
        const keep = page.getByRole('radiogroup').getByRole('radio');
        await expect(keep).toHaveCount(2);
        await expectFullBlockHits(keep);
        await expectNoCompetingHits(keep);
      });

      test('bounds KitButton reach next to actions and fields at minimum Page Zoom @webkit', async ({
        page,
      }) => {
        await page.goto(path);
        await page.locator('html').evaluate((root, zoom) => {
          root.style.fontSize = `${zoom}%`;
        }, PAGE_ZOOM_MIN);
        const sheet = await openInspector(page);
        const inline = sheet.getByRole('button', { name: /^(Cancel|Save changes)$/ });
        await expect(inline.first()).toHaveCSS('height', '18px');
        await expectNoCompetingHits(inline);

        const date = await openDueDate(page);
        const actions = date.getByRole('button', { name: /^(Apply|Clear)$/ });
        await actions.first().scrollIntoViewIfNeeded();
        await expect(actions.first()).toHaveCSS('height', '16px');
        await expect(date.getByLabel('Due date')).toBeInViewport();
        await expectNoCompetingHits(actions);
      });
    }
  });
}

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
      await page.goto(path);
      await page.getByRole('button', { name: 'Archive trail' }).click();
      const dialog = page.getByRole('dialog', { name: 'Archive this trail?' });
      const archive = dialog.getByRole('button', { name: 'Archive', exact: true });
      const cancel = dialog.getByRole('button', { name: 'Cancel' });
      await expect(cancel).toBeFocused();
      await expect(dialog.getByRole('button')).toHaveText(['Archive', 'Cancel']);

      const [top, bottom] = await Promise.all([bounds(archive), bounds(cancel)]);
      expect(bottom.top - top.bottom).toBeCloseTo(8);
      expect(top.left).toBeCloseTo(bottom.left, 0);
      expect(top.width).toBeCloseTo(bottom.width, 0);
      if (phone) {
        expect(top.height).toBe(36);
        const actions = dialog.getByRole('button');
        expect(await measureHitAreas(page, actions)).toEqual({ checked: 2, misses: [] });
      } else {
        expect(top.height).toBeGreaterThanOrEqual(36);
        expect(bottom.height).toBeGreaterThanOrEqual(36);
      }
      await pressTab(page, true);
      await expect(archive).toBeFocused();
      await pressTab(page);
      await expect(cancel).toBeFocused();

      const body = cancel.locator('xpath=../..');
      await expect(body).toHaveCSS('overflow-y', 'auto');
      for (const fontSize of ['16px', '8px']) {
        await page.evaluate((size) => {
          document.documentElement.style.fontSize = size;
        }, fontSize);
        if (phone) await expectNoCompetingHits(dialog.getByRole('button'));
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
    });
  });
}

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

test.describe('phone with a keyboard-panned visual viewport', () => {
  test.use({ viewport: { width: 390, height: 793 }, hasTouch: true });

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
