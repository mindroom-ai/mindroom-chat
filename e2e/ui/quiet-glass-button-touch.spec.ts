import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  PAGE_ZOOM_DEFAULT,
  PAGE_ZOOM_MAX,
  PAGE_ZOOM_MIN,
} from '../../src/app/preferences/settings';
import { cornersOf } from '../helpers/cardCorners';
import { seedSettings } from '../helpers/designChoices';
import { contrastRatio, type Rgba } from '../helpers/glassVisual';
import {
  bounds,
  boxedTouchPoint,
  expectNoCompetingHits,
  expectPageZoom,
  measureHitAreas,
  setInlinePageZoom,
  tapBoxedTarget,
} from '../helpers/hitAreas';

const path = '/e2e/fixtures/quiet-glass-kit.html';
const inspector = (page: Page) => page.getByRole('dialog', { name: 'Trail inspector' });
const openInspector = async (page: Page) => {
  await page.getByRole('button', { name: 'Open modal inspector' }).click();
  const sheet = inspector(page);
  await expect(sheet).toBeVisible();
  return sheet;
};

const openArchiveConfirmation = async (page: Page) => {
  await page.getByRole('button', { name: 'Archive trail' }).click();
  return page.getByRole('dialog', { name: 'Archive this trail?' });
};

const buttonFace = (target: Locator) =>
  target.evaluate((button) => {
    const paintsFill = (el: Element) => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)';
    // Fine pointers paint the native root; coarse pointers paint its child face.
    const face = Array.from(button.children).find(paintsFill) ?? button;
    const { height, width, x, y } = face.getBoundingClientRect();
    const root = button.getBoundingClientRect();
    const { paddingInlineStart, paddingInlineEnd, borderLeftWidth, borderRightWidth } =
      getComputedStyle(face);
    const start = parseFloat(paddingInlineStart);
    const end = parseFloat(paddingInlineEnd);
    const borders = parseFloat(borderLeftWidth) + parseFloat(borderRightWidth);
    const text = document.createRange();
    text.selectNodeContents(face);
    return {
      height,
      padding: [start, end],
      centerOffset: [
        x - root.x + (width - root.width) / 2,
        y - root.y + (height - root.height) / 2,
      ],
      filled: paintsFill(face) && (face === button || !paintsFill(button)),
      extraWidth: width - text.getBoundingClientRect().width - start - end - borders,
    };
  });

const parseRgb = (value: string): Rgba => {
  const [r, g, b, a = 1] = value.match(/[\d.]+/g)?.map(Number) ?? [];
  if (r === undefined || g === undefined || b === undefined) throw new Error(`Not RGB: ${value}`);
  return [r, g, b, a];
};

const expectButtonContrast = async (face: Locator) => {
  const { color, backgroundColor } = await face.evaluate((node) => {
    const css = getComputedStyle(node);
    return { color: css.color, backgroundColor: css.backgroundColor };
  });
  const background = parseRgb(backgroundColor);
  expect(background[3]).toBe(1);
  expect(
    contrastRatio(parseRgb(color), background),
    `${color} on ${backgroundColor}`
  ).toBeGreaterThanOrEqual(4.5);
  return backgroundColor;
};

const expectBoxedHits = async (button: Locator, snapOutsideTop = false) => {
  const { width, height, center, edges, diagnostic } = await button.evaluate((node, snapTop) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const cx = x + width / 2;
    const cy = y + height / 2;
    const axes = [
      ['right', 1, 0],
      ['left', -1, 0],
      ['bottom', 0, 1],
      ['top', 0, -1],
    ] as const;
    const probes = axes.map(([edge, dx, dy]) => {
      const at = (offset: number) => {
        const x = cx + dx * (width / 2 + offset);
        const sampleY = cy + dy * (height / 2 + offset);
        const y = snapTop && edge === 'top' && offset > 0 ? Math.floor(sampleY) : sampleY;
        return { x, y, stack: document.elementsFromPoint(x, y) };
      };
      const inside = at(-1);
      const outside = at(1);
      const ownership = { inside: inside.stack[0] === node, outside: outside.stack.includes(node) };
      return { edge, inside, outside, ownership };
    });
    const edges = probes.map(({ ownership }) => ownership);
    const bad = probes.filter(({ ownership }) => !ownership.inside || ownership.outside);
    const centerHit = document.elementFromPoint(cx, cy);
    const center = centerHit === node;
    if (!bad.length && center) return { width, height, center, edges, diagnostic: '' };
    const describe = (el: Element | null | undefined) =>
      el && {
        tag: el.localName,
        role: el.getAttribute('role'),
        label: (el.getAttribute('aria-label') ?? el.textContent)?.trim().slice(0, 80),
        target: el === node,
      };
    const hit = ({ x, y, stack }: (typeof probes)[number]['inside']) => ({
      x,
      y,
      owner: describe(stack[0]?.closest('button, [role="option"], a[href]')),
      stack: stack.slice(0, 5).map(describe),
    });
    const root = document.documentElement;
    const list = node.closest('[role="listbox"]');
    const diagnostic = JSON.stringify({
      target: describe(node),
      rect: { x, y, width, height },
      scrollport: list?.getBoundingClientRect(),
      scroll: [list?.scrollLeft, list?.scrollTop, scrollX, scrollY],
      zoom: {
        inline: root.style.fontSize,
        computed: getComputedStyle(root).fontSize,
        dpr: devicePixelRatio,
        viewportScale: visualViewport?.scale,
      },
      transform: getComputedStyle(node).transform,
      pseudo: ['::before', '::after'].map((part) => {
        const { content, insetBlockStart, pointerEvents } = getComputedStyle(node, part);
        return { part, content, insetBlockStart, pointerEvents };
      }),
      center: describe(centerHit),
      failedEdges: bad.map(({ edge, inside, outside }) => ({
        edge,
        inside: hit(inside),
        outside: hit(outside),
      })),
    });
    return { width, height, center, edges, diagnostic };
  }, snapOutsideTop);
  expect.soft(width, 'native root width').toBeGreaterThanOrEqual(44);
  expect.soft(height, 'native root height').toBeGreaterThanOrEqual(44);
  expect.soft(center, `the face does not intercept hits on the root ${diagnostic}`).toBe(true);
  expect
    .soft(edges, `edge ownership ends at the native root ${diagnostic}`)
    .toEqual(Array.from({ length: 4 }, () => ({ inside: true, outside: false })));
};

// The phone FormSheet can move as a unit while its Folds modal ancestor enters.
const waitForForkRows = async (list: Locator) => {
  await expect
    .poll(
      () =>
        list.evaluate(async (node) => {
          const ancestors: Element[] = [];
          for (let el: Element | null = node; el; el = el.parentElement) ancestors.push(el);
          const sample = () =>
            JSON.stringify({
              rects: [node, ...Array.from(node.querySelectorAll('[role="option"]'))].map((el) => {
                const { x, y, width, height } = el.getBoundingClientRect();
                return [x, y, width, height];
              }),
              scroll: [node.scrollLeft, node.scrollTop, scrollX, scrollY],
            });
          const finiteMotion = ({ effect, pending, playState }: Animation) =>
            (pending || playState === 'running') &&
            Number.isFinite(effect?.getComputedTiming().endTime);
          const moving = () =>
            document.fonts.status === 'loading' ||
            ancestors.some((el) => el.getAnimations().some(finiteMotion));
          const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
          const before = sample();
          if (moving()) return false;
          await nextFrame();
          if (sample() !== before || moving()) return false;
          await nextFrame();
          return sample() === before && !moving();
        }),
      { message: 'Fork rows stay at the same fractional bounds after the sheet settles' }
    )
    .toBe(true);
};

// Unlike measureHitAreas, do not excuse a clipped target at a scroll boundary.
const expectFullBlockHits = async (buttons: Locator) => {
  for (const button of await buttons.all()) {
    const { label, height, hits } = await button.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      const layerHeight = parseFloat(getComputedStyle(node, '::after').height) || 0;
      const hits = [-21, 21].map((offset) =>
        node.contains(document.elementFromPoint(x + width / 2, y + height / 2 + offset))
      );
      return {
        label: node.getAttribute('aria-label') ?? node.textContent,
        height: Math.max(height, layerHeight),
        hits,
      };
    });
    expect(hits, `hits 21px from the centre of ${label}`).toEqual([true, true]);
    expect(height, `hit height for ${label}`).toBeGreaterThanOrEqual(44);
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

    const zooms = phone ? [PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN, PAGE_ZOOM_MAX] : [PAGE_ZOOM_DEFAULT];
    for (const zoom of zooms) {
      const title = `keeps KitButton proportions and touch roots at ${zoom}% Page Zoom @webkit`;
      test(title, async ({ page }) => {
        await page.goto(path);
        if (zoom !== PAGE_ZOOM_DEFAULT) await setInlinePageZoom(page, zoom);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(phone);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));

        const check = async (button: Locator, height: number, padding: number) => {
          await button.scrollIntoViewIfNeeded();
          await expect(button).toHaveJSProperty('tagName', 'BUTTON');
          const face = await buttonFace(button);
          expect(face.filled).toBe(true);
          expect(face.height).toBe((height * zoom) / PAGE_ZOOM_DEFAULT);
          const scaledPadding = (padding * zoom) / PAGE_ZOOM_DEFAULT;
          expect(face.padding).toEqual([scaledPadding, scaledPadding]);
          for (const offset of face.centerOffset) expect(Math.abs(offset)).toBeLessThan(0.5);
          expect(Math.abs(face.extraWidth)).toBeLessThan(1);
          if (phone) await expectBoxedHits(button);
          else await expect(button).toHaveCSS('height', `${height}px`);
        };

        const small = page.getByRole('button', { name: 'Preview trail' });
        await check(small, phone ? 32 : 28, phone ? 12 : 10);
        if (phone && zoom === PAGE_ZOOM_DEFAULT) {
          expect(await measureHitAreas(page, small)).toEqual({ checked: 1, misses: [] });
        }

        const sheet = await openInspector(page);
        const inline = sheet.getByRole('button', { name: /^(Cancel|Save changes)$/ });
        await expect(inline).toHaveCount(2);
        for (const action of await inline.all()) {
          await check(action, phone ? 36 : 32, phone ? 16 : 13);
        }
        if (phone) await expectNoCompetingHits(inline);

        if (phone && zoom === PAGE_ZOOM_DEFAULT) {
          expect(await measureHitAreas(page, inline)).toEqual({ checked: 2, misses: [] });
          const date = await openDueDate(page);
          const months = date.getByRole('button', { name: /^(Previous|Next) month$/ });
          await months.first().scrollIntoViewIfNeeded();
          expect(await measureHitAreas(page, months)).toEqual({ checked: 2, misses: [] });
          await expectNoCompetingHits(months);
        }
      });
    }

    if (phone) {
      test('forces the coarse button face and its label to system colors', async ({ page }) => {
        await page.goto(`${path}?buttonRollout`);
        const button = page.getByRole('button', { name: 'Review warning' });
        const label = button.getByText('Review warning', { exact: true });
        const authorColor = 'rgb(255, 0, 221)';
        await label.evaluate((element, color) => {
          (element as HTMLElement).style.color = color;
        }, authorColor);
        await expect(label).toHaveCSS('color', authorColor);

        await page.emulateMedia({ forcedColors: 'active' });
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const colors = await button.evaluate((element) => {
          const probe = document.createElement('span');
          probe.style.cssText =
            'position:absolute;visibility:hidden;background-color:ButtonFace;color:ButtonText';
          document.body.append(probe);
          const system = getComputedStyle(probe);
          const face = getComputedStyle(element.firstElementChild!);
          return {
            actual: [face.backgroundColor, face.color, face.borderTopColor],
            system: [system.backgroundColor, system.color, system.color],
          };
        });
        expect(colors.actual).toEqual(colors.system);
        await expect(label).not.toHaveCSS('color', authorColor);
      });
    }

    for (const theme of ['light', 'midnight']) {
      const title = `paints large SDK Button variants with contrast in ${theme} @webkit`;
      test(title, async ({ page }) => {
        await page.goto(`${path}?theme=${theme}&buttonRollout`);
        await expect(page.locator('html')).toHaveAttribute(
          'data-theme-kind',
          theme === 'light' ? 'light' : 'dark'
        );
        const group = page.getByRole('main', { name: 'Button rollout' });
        const painted = (root: Locator) => (phone ? root.locator(':scope > span') : root);
        const warningLabel = 'Review warning';
        const successLabel = 'Confirm changes';
        const warning = group.getByRole('button', { name: warningLabel });
        const success = group.getByRole('button', { name: successLabel });
        for (const [root, labelText, height, padding, gap, before] of [
          [warning, warningLabel, 40, 16, 8, true],
          [success, successLabel, 48, 20, 12, false],
        ] as const) {
          const face = painted(root);
          await expect(face).toHaveCSS('height', `${height}px`);
          await expect(face).toHaveCSS('padding-inline-start', `${padding}px`);
          await expect(face).toHaveCSS('padding-inline-end', `${padding}px`);
          await expect(face).toHaveCSS('column-gap', `${gap}px`);
          await expect(root).toHaveCSS('height', `${phone ? Math.max(44, height) : height}px`);
          const mark = await bounds(root.locator('[aria-hidden="true"]'));
          const label = await bounds(root.getByText(labelText, { exact: true }));
          expect(before ? label.left - mark.right : mark.left - label.right).toBeCloseTo(gap);
          const rest = await expectButtonContrast(face);
          if (!phone) {
            await root.hover();
            const hover = await expectButtonContrast(face);
            expect(hover).not.toBe(rest);
            await page.mouse.down();
            expect(await expectButtonContrast(face)).not.toBe(hover);
            await page.mouse.up();
          }
        }
        await expect(warning).toHaveAttribute('type', 'button');
        await expect(warning).not.toHaveAttribute('pill');
        await expect(warning).not.toHaveAttribute('fullwidth');
        expect((await bounds(warning)).width).toBeCloseTo((await bounds(group)).width);
        expect((await bounds(painted(warning))).width).toBeCloseTo((await bounds(warning)).width);
        const radius = await painted(warning).evaluate((node) =>
          parseFloat(getComputedStyle(node).borderTopLeftRadius)
        );
        expect(radius).toBeGreaterThanOrEqual(20);
        if (phone) {
          await expectBoxedHits(warning);
          await success.tap();
        }
        await expect(success).toBeDisabled();
        await expect(success).toHaveCSS('opacity', '0.5');
      });
    }

    test('profile actions stay gapless and only grow on touch screens @webkit', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1200, height: 820 });
      await page.goto(`${path}?peekAndProfile`);
      const actions = page.getByRole('group', { name: 'Profile actions' }).getByRole('button');
      await expect(actions).toHaveCount(2);
      for (const action of await actions.all()) {
        await expect(action).toHaveCSS('height', phone ? '44px' : '28px');
      }
      const [open, edit] = await Promise.all([bounds(actions.first()), bounds(actions.last())]);
      expect(edit.top).toBe(open.top);
      expect(edit.left - open.right).toBe(0);
      if (phone) await expectFullBlockHits(actions);
      await expectNoCompetingHits(actions);
    });

    test('wrapped capture peek actions clear the thread row and stay inside the peek @webkit', async ({
      page,
    }) => {
      await page.goto(`${path}?peekAndProfile`);
      const row = page.getByRole('button', { name: 'Capture thread' });
      const peek = page.getByRole('group', { name: 'Capture peek' });
      const actions = peek.getByRole('button');
      await expect(actions).toHaveCount(2);
      await expectNoCompetingHits(row.or(actions));
      if (phone) await expectFullBlockHits(actions);

      const expectSpacing = async (outerGap: number, rowGap: number, endPadding: number) => {
        const [thread, first, last, container] = await Promise.all([
          bounds(row),
          bounds(actions.first()),
          bounds(actions.last()),
          bounds(peek),
        ]);
        expect(first.top - thread.bottom).toBe(outerGap);
        expect(last.top - first.bottom).toBe(rowGap);
        expect(container.bottom - last.bottom).toBe(endPadding);
      };
      await expectSpacing(phone ? 6 : 3, phone ? 12 : 6, phone ? 6 : 2);
      if (phone) {
        await setInlinePageZoom(page, PAGE_ZOOM_MIN);
        await expect(peek).toHaveCSS('padding-block-end', '3px');
        await expectSpacing(3, 6, 3);
        await expectNoCompetingHits(row.or(actions));
      }
    });

    test('keeps the pending moderation arc distinct from the critical face @webkit', async ({
      page,
    }) => {
      await page.goto(`${path}?theme=midnight&pendingModeration`);
      await expect(page.locator('html')).toHaveClass(/\bmidnight-theme\b/);
      const ban = page.getByRole('button', { name: 'Ban', exact: true });
      await ban.click();
      const confirm = page.locator('form').getByRole('button', { name: 'Ban', exact: true });
      await expect(confirm).toHaveAttribute('type', 'submit');
      await confirm.click();
      await expect(confirm).toBeDisabled();
      const face = phone ? confirm.locator(':scope > span') : confirm;
      const background = await expectButtonContrast(face);
      const arc = face.locator('svg path').last();
      await expect(arc).toBeVisible();
      const fill = await arc.evaluate((path) => getComputedStyle(path).fill);
      expect(
        contrastRatio(parseRgb(fill), parseRgb(background)),
        `${fill} on ${background}`
      ).toBeGreaterThanOrEqual(3);
    });

    if (phone) {
      test('fills the config recovery action on a narrow phone @webkit', async ({
        page,
        browserName,
      }) => {
        await page.setViewportSize({ width: 320, height: 844 });
        await page.goto(`${path}?theme=midnight&configRecovery`);
        const retry = page.getByRole('button', { name: 'Retry', exact: true });
        const copy = page.getByText('Failed to load client configuration file.', { exact: true });
        const face = retry.locator(':scope > span');
        await expect(face).toHaveCSS('background-color', 'rgb(160, 39, 63)');
        for (const zoom of [PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN]) {
          await setInlinePageZoom(page, zoom);
          await expectPageZoom(page, zoom);
          // Use an integral point outside this fractional WebKit edge.
          await expectBoxedHits(retry, browserName === 'webkit');
          const [root, painted, column] = await Promise.all([
            bounds(retry),
            bounds(face),
            bounds(copy.locator('..')),
          ]);
          expect(root.width).toBeCloseTo(column.width, 0);
          const inset = Math.max(
            Math.abs(painted.left - root.left),
            Math.abs(root.right - painted.right)
          );
          expect.soft(inset, `face fills the native root at ${zoom}%`).toBeLessThan(0.5);
        }
      });

      for (const zoom of [PAGE_ZOOM_MIN, PAGE_ZOOM_MAX]) {
        const title = `keeps both month arrows reachable at ${zoom}% Page Zoom on a narrow phone @webkit`;
        test(title, async ({ page }) => {
          await page.setViewportSize({ width: 320, height: 844 });
          await page.goto(`${path}?dueTime`);
          await setInlinePageZoom(page, zoom);
          expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await openInspector(page);
          const date = await openDueDate(page);
          await expect(date.getByLabel('Due date')).toHaveAttribute('type', 'datetime-local');
          const calendar = date.getByRole('group', { name: 'Calendar' });
          const heading = calendar.locator('[aria-live="polite"]');
          const previous = calendar.getByRole('button', { name: 'Previous month' });
          const next = calendar.getByRole('button', { name: 'Next month' });

          // Reach the long heading without relying on the arrows under test.
          const activeDay = calendar.locator('button[aria-pressed][tabindex="0"]');
          for (let i = 0; i < 3; i += 1) await activeDay.press('PageDown');
          await expect(heading).toHaveText('September 2030');
          await expect(heading).toBeVisible();

          const panel = await bounds(date);
          for (const arrow of [previous, next]) {
            await expect.soft(arrow).toBeInViewport({ ratio: 1 });
            await expectBoxedHits(arrow);
            const root = await bounds(arrow);
            const glyph = await bounds(arrow.locator('svg'));
            expect
              .soft(root.left, 'arrow starts inside the popup')
              .toBeGreaterThanOrEqual(panel.left);
            expect.soft(root.right, 'arrow ends inside the popup').toBeLessThanOrEqual(panel.right);
            expect
              .soft(glyph.width, 'the glyph keeps its square proportions')
              .toBeCloseTo(glyph.height, 0);
            expect.soft(glyph.left - root.left).toBeCloseTo(root.right - glyph.right, 0);
            expect.soft(glyph.top - root.top).toBeCloseTo(root.bottom - glyph.bottom, 0);
          }
          await expectNoCompetingHits(previous.or(next));

          const nextBox = await bounds(next);
          await page.touchscreen.tap(nextBox.right - 2, (nextBox.top + nextBox.bottom) / 2);
          await expect(heading).toHaveText('October 2030');
          const previousBox = await bounds(previous);
          await page.touchscreen.tap(
            previousBox.left + 2,
            (previousBox.top + previousBox.bottom) / 2
          );
          await expect(heading).toHaveText('September 2030');
        });
      }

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
        const dialog = await openArchiveConfirmation(page);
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
        for (const name of ['Run', 'Fix']) {
          const face = edit.getByRole('button', { name, exact: true }).locator(':scope > span');
          const { width, height } = await bounds(face);
          const radius = Math.min(...(await face.evaluate(cornersOf)));
          expect
            .soft(radius, `${name} has pill corners on the painted face`)
            .toBeGreaterThanOrEqual(Math.min(width, height) / 2);
        }
        await expectFullBlockHits(buttons);
        await expectNoCompetingHits(buttons);
        await setInlinePageZoom(page, PAGE_ZOOM_MIN);
        await expectNoCompetingHits(buttons);
      });

      test('keeps the AI selection shell compact without shrinking its touch targets @webkit', async ({
        page,
      }) => {
        for (const zoom of [PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN, PAGE_ZOOM_MAX]) {
          await test.step(`selection at ${zoom}% Page Zoom`, async () => {
            await page.goto(`${path}?touchFamilies&selection`);
            if (zoom !== PAGE_ZOOM_DEFAULT) await setInlinePageZoom(page, zoom);
            const draft = page.locator('[contenteditable]');
            await draft.evaluate((node) => {
              node.focus();
              window.getSelection()?.selectAllChildren(node);
            });
            const selection = page.getByRole('group', { name: 'Selection', exact: true });
            const actions = selection.getByRole('button');
            await expect(actions).toHaveCount(3);
            await page.evaluate(() => document.fonts.ready.then(() => undefined));
            if (zoom === PAGE_ZOOM_DEFAULT) {
              expect((await bounds(selection)).height).toBe(36);
              expect((await buttonFace(actions.first())).height).toBe(28);
              await expect(selection).toHaveCSS('border-start-start-radius', '18px');
              await expectFullBlockHits(actions);
            }

            await selection.evaluate(
              async (node, width) => {
                node.style.maxInlineSize = width;
                // Give the resized flex lines a paint before probing the compositor's hit data.
                const nextFrame = () =>
                  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
                await nextFrame();
                await nextFrame();
              },
              zoom === PAGE_ZOOM_MAX ? '160px' : '120px'
            );
            const rowGap = await actions.evaluateAll((buttons) => {
              const first = buttons.at(0)?.getBoundingClientRect();
              const last = buttons.at(-1)?.getBoundingClientRect();
              return first && last ? last.top - first.bottom : 0;
            });
            expect(rowGap).toBeGreaterThan(0);
            expect(
              await draft.evaluate((node) => {
                const range = window.getSelection();
                return range !== null && !range.isCollapsed && node.contains(range.anchorNode);
              })
            ).toBe(true);
            for (const action of await actions.all()) await expectBoxedHits(action);
            await expectNoCompetingHits(actions);
          });
        }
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

      test('stacked confirmation actions do not compete for taps @webkit', async ({ page }) => {
        await page.goto(path);
        const dialog = await openArchiveConfirmation(page);
        const actions = dialog.getByRole('button');
        await expect(actions).toHaveCount(2);
        expect((await buttonFace(actions.first())).height).toBe(36);
        expect(await measureHitAreas(page, actions)).toEqual({ checked: 2, misses: [] });
        await expectNoCompetingHits(actions);
        await setInlinePageZoom(page, PAGE_ZOOM_MIN);
        await expectNoCompetingHits(actions);
      });

      test('fork destination rows keep their hits inside the scrollport @webkit', async ({
        page,
      }) => {
        await page.goto(`${path}?forkRooms`);
        const dialog = page.getByRole('dialog', { name: 'Fork to room' });
        const list = dialog.getByRole('listbox');
        const rows = list.getByRole('option');
        const search = dialog.getByRole('combobox');
        const orchard = rows.filter({ hasText: 'Orchard' });
        const title = orchard.getByText('Orchard', { exact: true });
        const warning = orchard.locator('[data-fork-room-agent-warning]');
        for (const zoom of [PAGE_ZOOM_DEFAULT, PAGE_ZOOM_MIN]) {
          if (zoom !== PAGE_ZOOM_DEFAULT) await setInlinePageZoom(page, zoom);
          await expect(rows).toHaveCount(3);
          await expect(list).toHaveCSS('overflow-y', 'auto');
          await waitForForkRows(list);
          for (const row of await rows.all()) {
            await expect(row).toHaveJSProperty('tagName', 'BUTTON');
            await expectBoxedHits(row);
          }
          for (const name of ['Garden', 'Nursery']) {
            await expect(rows.filter({ hasText: name })).toHaveCSS('height', '44px');
          }
          await expectNoCompetingHits(rows);

          await search.press('End');
          await expect(search).toBeFocused();
          await expect(orchard).toHaveAttribute('aria-selected', 'true');
          await expect(search).toHaveAttribute(
            'aria-activedescendant',
            (await orchard.getAttribute('id'))!
          );
          await expect(warning).toContainText('Workshop');
          const [heading, badge, active, scrollport] = await Promise.all([
            bounds(title),
            bounds(warning),
            bounds(orchard),
            bounds(list),
          ]);
          expect(badge.top).toBeGreaterThanOrEqual(heading.bottom);
          expect(badge.bottom).toBeLessThanOrEqual(active.bottom);
          expect(active.top).toBeGreaterThanOrEqual(scrollport.top);
          expect(active.bottom).toBeLessThanOrEqual(scrollport.bottom);

          await search.fill('Orchard');
          await expect(rows).toHaveCount(1);
          await waitForForkRows(list);
          await expectBoxedHits(orchard);
          await search.fill('');
        }
      });

      test('bounds KitButton reach next to actions and fields at minimum Page Zoom @webkit', async ({
        page,
      }) => {
        await page.goto(path);
        await setInlinePageZoom(page, PAGE_ZOOM_MIN);
        const sheet = await openInspector(page);
        const inline = sheet.getByRole('button', { name: /^(Cancel|Save changes)$/ });
        expect((await buttonFace(inline.first())).height).toBe(18);
        await expectNoCompetingHits(inline);

        const date = await openDueDate(page);
        const actions = date.getByRole('button', { name: /^(Apply|Clear)$/ });
        await actions.first().scrollIntoViewIfNeeded();
        expect((await buttonFace(actions.first())).height).toBe(16);
        await expect(date.getByLabel('Due date')).toBeInViewport();
        await expectNoCompetingHits(actions);
      });
    }
  });
}

test.describe('lone Settings actions', () => {
  const settingsPath = `${path}?actionEdges=settings`;
  const restores = (page: Page) => page.getByRole('button', { name: /^Restore / });

  test.describe('touch pointer', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'reduce' });

    for (const zoom of [PAGE_ZOOM_MIN, PAGE_ZOOM_MAX]) {
      const limit = zoom === PAGE_ZOOM_MIN ? 'minimum' : 'maximum';
      const title = `adjacent Settings actions retain independent hits at ${limit} Page Zoom @webkit`;
      test(title, async ({ page }) => {
        await seedSettings(page, { pageZoom: zoom });
        await page.goto(settingsPath);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const root = page.locator('html');
        await expect.poll(() => root.evaluate((node) => node.style.fontSize)).toBe(`${zoom}%`);
        const selectPack = page.getByRole('button', { name: 'Select', exact: true });
        const actions = restores(page).or(selectPack);
        await expect(actions).toHaveCount(4);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await actions.last().scrollIntoViewIfNeeded();
        expect(await measureHitAreas(page, actions)).toEqual({ checked: 4, misses: [] });
        await expectNoCompetingHits(actions);

        let calls = '';
        for (const name of ['Alder', 'Birch', 'Cedar', 'Select']) {
          const action =
            name === 'Select'
              ? selectPack
              : page.getByRole('button', { name: `Restore ${name}`, exact: true });
          const slot = action.locator('..');
          await expect(slot).toBeInViewport({ ratio: 0.99 });
          const slotBox = await bounds(slot);
          const { left, top, width, height } = await bounds(action);
          const { height: faceHeight } = await buttonFace(action);
          if (zoom === PAGE_ZOOM_MIN) expect(faceHeight).toBeLessThan(44);
          else expect(faceHeight).toBeGreaterThan(44);

          // Kit owns a 44px in-flow root minimum; SettingTile reserves a slot for that root.
          const targetWidth = Math.max(44, width);
          const targetHeight = Math.max(44, height);
          expect(slotBox.width).toBeGreaterThanOrEqual(targetWidth);
          expect(slotBox.height).toBeGreaterThanOrEqual(targetHeight);
          const x = left + width / 2;
          const y = top + height / 2;
          const reachX = targetWidth / 2 - 2;
          const reachY = targetHeight / 2 - 2;
          for (const [dx, dy] of [
            [0, -reachY],
            [0, reachY],
            [-reachX, 0],
            [reachX, 0],
          ] as const) {
            await page.touchscreen.tap(Math.round(x + dx), Math.round(y + dy));
            calls += `${name}:true;`;
            await expect(root).toHaveAttribute('data-touch-action', calls);
          }
        }
      });
    }
  });

  test('Settings slots stay compact with a fine pointer @webkit', async ({ page }) => {
    await page.goto(settingsPath);
    expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
    const action = restores(page).first();
    await expect(action).toBeVisible();
    const button = await bounds(action);
    const slot = await bounds(action.locator('..'));
    expect(slot.height).toBe(button.height);
    expect(slot.height).toBeLessThan(44);
  });
});

test.describe('real Settings action targets', () => {
  test.use({
    viewport: { width: 320, height: 844 },
    hasTouch: true,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    locale: 'en-US',
  });

  type Section = 'account' | 'advanced' | 'archive';
  const openSettings = async (page: Page, section: Section, zoom: number, rtl = false) => {
    await seedSettings(page, { pageZoom: zoom });
    await page.goto(`${path}?settingsActions=${section}${rtl ? '&dir=rtl' : ''}`);
    await expectPageZoom(page, zoom);
    if (rtl) await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
  };

  test('Advanced and its first child own separate hits in narrow RTL @webkit', async ({ page }) => {
    await openSettings(page, 'advanced', PAGE_ZOOM_MAX, true);
    const fold = page.getByRole('button', { name: 'Advanced', exact: true });
    const connections = page.getByRole('button', { name: 'Open Connections', exact: true });
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await tapBoxedTarget(fold);
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await fold.press('Space');
    await expect(fold).toBeFocused();
    await expect(connections).toHaveCount(0);
    await fold.press('Enter');
    await expect(connections).toBeVisible();
    await expectNoCompetingHits(fold.or(connections));
    await tapBoxedTarget(connections);
    await expect(page.locator('html')).toHaveAttribute('data-settings-action', 'connections;');
    await expect(page).toHaveURL('/manage-connections/?view=overview');
  });

  test('Restore owns its native slot without activating the room title @webkit', async ({
    page,
  }) => {
    await openSettings(page, 'archive', PAGE_ZOOM_MAX, true);
    const title = page.getByRole('button', { name: /^AlderNotebook/ });
    const restore = page.getByRole('button', { name: /^Restore AlderNotebook/ });
    await expect(restore).toBeEnabled();
    await expectNoCompetingHits(restore.or(title));
    await tapBoxedTarget(restore);
    await expect(restore).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Restore Birch' })).toBeEnabled();
    await tapBoxedTarget(restore);
    await expect(page.locator('html')).toHaveAttribute('data-settings-action', 'restore;');
    await title.tap();
    await expect(page.locator('html')).toHaveAttribute(
      'data-settings-action',
      'restore;open-room;'
    );
  });

  test('the provider link and Delete have disjoint native targets @webkit', async ({
    page,
    context,
  }) => {
    const issuer = 'https://provider.example.test';
    const manage = `${issuer}/manage`;
    const deactivateUrl = `${manage}?action=org.matrix.account_deactivate`;
    await context.route(`${issuer}/**`, (route) => route.fulfill({ body: 'Provider portal' }));
    await page.route('**/_matrix/**', (route) => {
      if (route.request().method() !== 'GET') return route.abort();
      const json = route.request().url().endsWith('/auth_metadata')
        ? { issuer, account_management_uri: manage }
        : { capabilities: {} };
      return route.fulfill({ json });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await openSettings(page, 'account', PAGE_ZOOM_MIN);
    const link = page.getByRole('link', { name: 'Open Provider Portal', exact: true });
    const remove = page.getByRole('button', { name: 'Delete / Deactivate', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Delete / Deactivate Account' });
    await expect(link).toHaveAttribute('href', deactivateUrl);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noreferrer noopener');
    const { x, y } = await boxedTouchPoint(link, 'link');
    await expectNoCompetingHits(link.or(remove));
    const [popup] = await Promise.all([context.waitForEvent('page'), page.touchscreen.tap(x, y)]);
    await expect(popup).toHaveURL(deactivateUrl);
    await expect(dialog).toHaveCount(0);
    await popup.close();
    await tapBoxedTarget(remove);
    await expect(dialog).toBeVisible();
    expect(context.pages()).toEqual([page]);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });
});
