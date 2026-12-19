import { expect, test, type Locator, type Page } from '@playwright/test';
import { workflowContent } from '../../src/app/messages/workflow-run/workflowRunEvents.test-utils';
import { WORKFLOW_RUN_CONTENT_KEY } from '../../src/app/matrix/protocol/workflowRunContent';
import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';
import { disposableHomeserverIsUp, DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import { boxedTouchPoint, expectNoCompetingHits } from '../helpers/hitAreas';
import { sendRoomMessage } from '../helpers/matrix';
import { openPanelRoom } from '../helpers/sidePanels';

test.use({ video: 'off' });

test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

const expectNoOverflow = async (page: Page) => {
  const overflowing = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll(
        ':root, main, [data-workflow-run-card], [data-workflow-run-shelf], details[open] ul, ' +
          '[data-workflow-run-shelf] [data-message-id], [data-workflow-run-shelf] [data-message-toolbar]'
      )
    )
      .filter((el) => el.scrollWidth > el.clientWidth)
      .map((el) => el.getAttribute('aria-label') ?? el.tagName)
  );
  expect(overflowing).toEqual([]);
};

test.describe('workflow run cards fixture', () => {
  for (const [label, viewport] of [
    ['wide', { width: 1280, height: 900 }],
    ['phone', { width: 390, height: 844 }],
  ] as const) {
    test(`renders live cards, compact receipts and a grouped shelf at ${label} width`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.goto('/e2e/fixtures/workflow-run.html?lang=en');

      const live = page.locator('[data-workflow-run-status="running"]');
      await expect(live.getByText('Audit the sample module')).toBeVisible();
      const livePhases = live.getByText('3 phases');
      await expect(livePhases).toBeVisible();
      await expect(live.getByTitle('Audit', { exact: true })).toBeHidden();
      await livePhases.click();
      await expect(live.getByTitle('Audit', { exact: true })).toBeVisible();
      await livePhases.click();
      await expect(live.getByText(/Check the sample module for compatibility/)).toHaveCSS(
        '-webkit-line-clamp',
        '2'
      );
      await expect(
        live.locator('[data-workflow-live-status]').getByText(/Checking session and token changes/)
      ).toHaveCSS('-webkit-line-clamp', '2');
      await expect(
        page.locator('[data-workflow-live-status]').getByText(/Waiting for sign-off/)
      ).toBeVisible();
      await expect(
        page
          .locator('[data-workflow-run-status="waiting"]')
          .getByText('Waiting for you', { exact: true })
      ).toBeVisible();
      const stop = live.getByRole('button', { name: 'Stop' });
      await stop.focus();
      await expect(stop).toBeFocused();

      const receipt = page.getByRole('region', { name: 'Review API contract changes' });
      const toggle = receipt.getByRole('button', { name: /Review API contract changes/ });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle.getByText(/^24 steps done · 2 failed(?: · |$)/)).toBeVisible();
      await expect(receipt.getByText(/Compare the sample API contract/)).toBeHidden();
      await expectNoOverflow(page);

      const graph = receipt.getByRole('button', { name: 'Graph' });
      const transparent = 'rgba(0, 0, 0, 0)';
      await toggle.hover();
      const hover = await toggle.evaluate((el) => {
        const layer = getComputedStyle(el, '::before');
        return {
          background: layer.backgroundColor,
          width: Number.parseFloat(layer.width),
          headerWidth: el.parentElement!.getBoundingClientRect().width,
        };
      });
      expect(hover.background).not.toBe(transparent);
      expect(Math.abs(hover.width - hover.headerWidth)).toBeLessThanOrEqual(1);
      await expect(toggle).toHaveCSS('background-color', transparent);

      await graph.hover();
      expect(await toggle.evaluate((el) => getComputedStyle(el, '::before').backgroundColor)).toBe(
        transparent
      );
      await graph.click();
      const panel = page.getByTestId('workflow-panel');
      await expect(panel).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await panel.getByRole('button', { name: 'Close', exact: true }).click();

      const header = toggle.locator('..');
      const beforeHeader = (await header.boundingBox())!;
      const beforeGraph = (await graph.boundingBox())!;
      expect(beforeGraph.y).toBeGreaterThan(beforeHeader.y);
      await page.mouse.click(
        beforeGraph.x + beforeGraph.width / 2,
        (beforeHeader.y + beforeGraph.y) / 2
      );
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(panel).toHaveCount(0);
      await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');

      const headerBox = (await header.boundingBox())!;
      const graphBox = (await graph.boundingBox())!;
      await page.mouse.click(
        (graphBox.x + graphBox.width + headerBox.x + headerBox.width) / 2,
        graphBox.y + graphBox.height / 2
      );
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(receipt.getByText(/Compare the sample API contract/)).toBeVisible();
      await expect(receipt.locator('[data-workflow-live-status]')).toHaveCount(0);
      await expect(graph).toHaveCount(1);
      const phases = receipt.getByText('2 phases');
      await phases.click();
      await expect(receipt.getByTitle('SamplePhaseName'.repeat(24))).toBeVisible();
      await expectNoOverflow(page);
      await receipt.getByRole('button', { name: 'Run again', exact: true }).click();
      await toggle.click();
      await expect(receipt.getByRole('button', { name: 'Confirm run again' })).toBeHidden();
      await toggle.click();
      await receipt.getByRole('button', { name: 'Confirm run again' }).click();
      await expect(receipt.getByRole('button', { name: 'Starting…' })).toBeDisabled();

      const interrupted = page.getByRole('region', { name: 'Full repository audit' });
      const interruptedToggle = interrupted.getByRole('button', { name: /Full repository audit/ });
      await expect(
        interruptedToggle.getByText('Stopped at the cost limit ($2.00 of $2.00).', { exact: true })
      ).toBeVisible();
      await interruptedToggle.click();
      await interrupted.getByRole('button', { name: 'Resume' }).click();
      await expect(interrupted.getByRole('button', { name: 'Starting…' })).toBeDisabled();

      const shelf = page.locator('[data-workflow-run-shelf]');
      const shelfToggle = shelf.getByRole('button', { name: /3 workflows/ });
      await expect(shelfToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(shelfToggle).toContainText('1 done · 1 failed · 1 cancelled');
      await expect(shelfToggle.getByText(/6 steps done · at least/)).toHaveCSS(
        'white-space',
        'normal'
      );
      await expect(shelf.locator('[data-workflow-run-card]')).toHaveCount(0);
      await expectNoOverflow(page);
      await shelfToggle.click();
      await expect(shelf.locator('[data-workflow-run-card]')).toHaveCount(3);
      await expect(shelf.locator('[data-workflow-run-status="failed"]')).toBeVisible();
      await expectNoOverflow(page);
      await shelfToggle.click();
      await expect(shelf.locator('[data-workflow-run-status="failed"]')).toBeHidden();

      await expect(page.getByText('Answered: Yes')).toBeVisible();
      const option = page.getByRole('button', { name: 'Yes, deploy' });
      await option.focus();
      await expect(option).toBeFocused();
      await page.screenshot({
        path: testInfo.outputPath(`workflow-run-cards-${label}.png`),
        fullPage: true,
      });
    });
  }
});

test.describe('finished workflow receipt touch ownership', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });

  for (const opensGraph of [false, true]) {
    const owner = opensGraph ? 'Graph' : 'receipt';
    const title = `dispatches a ${owner} seam tap independently at minimum Page Zoom @webkit`;
    test(title, async ({ page }) => {
      await page.goto('/e2e/fixtures/workflow-run.html?lang=en');
      await page.locator('html').evaluate((html, zoom) => {
        html.style.fontSize = `${zoom}%`;
      }, PAGE_ZOOM_MIN);
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));

      const receipt = page
        .getByRole('region', { name: 'Run cards' })
        .getByRole('region', { name: 'Review API contract changes' });
      const toggle = receipt.getByRole('button', { name: /Review API contract changes/ });
      const graph = receipt.getByRole('button', { name: 'Graph', exact: true });
      const action = opensGraph ? graph : toggle;
      const panel = page.getByTestId('workflow-panel');
      const details = receipt.getByText(/Compare the sample API contract/);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(panel).toHaveCount(0);
      await action.scrollIntoViewIfNeeded();

      // Aim just inside each facing edge at the button's midline, in whole CSS pixels.
      const { x, y } = await action.evaluate((button, atStart) => {
        const box = button.getBoundingClientRect();
        return {
          x: atStart ? Math.ceil(box.left + 1) : Math.floor(box.right - 1),
          y: Math.round(box.top + box.height / 2),
        };
      }, opensGraph);
      const inputs = await action.evaluateHandle((button) => {
        const seen: string[] = [];
        const record = (event: Event) => {
          const hit = event.target instanceof Element && event.target.closest('button') === button;
          seen.push(`${event.type}:${String(event.isTrusted && hit)}`);
        };
        document.addEventListener('touchstart', record, true);
        document.addEventListener('click', record, true);
        return seen;
      });
      await page.touchscreen.tap(x, y);
      await expect
        .poll(() => inputs.evaluate((seen) => seen))
        .toEqual(['touchstart:true', 'click:true']);
      await expect(toggle).toHaveAttribute('aria-expanded', opensGraph ? 'false' : 'true');
      await expect(details).toBeVisible({ visible: !opensGraph });
      await expect(panel).toHaveCount(opensGraph ? 1 : 0);
      if (opensGraph) await expect(panel).toBeVisible();
    });
  }

  for (const dir of ['ltr', 'rtl'] as const) {
    for (const point of ['graph-inline-end', 'gutter-mid', 'gutter-inline-end'] as const) {
      const title = `dispatches a receipt trailing-edge ${point} tap in ${dir} @webkit`;
      test(title, async ({ page }) => {
        await page.goto(`/e2e/fixtures/workflow-run.html?lang=en&dir=${dir}`);
        const receipt = page
          .getByRole('region', { name: 'Run cards' })
          .getByRole('region', { name: 'Review API contract changes' });
        const toggle = receipt.getByRole('button', { name: /Review API contract changes/ });
        const graph = receipt.getByRole('button', { name: 'Graph', exact: true });
        const panel = page.getByTestId('workflow-panel');
        const details = receipt.getByText(/Compare the sample API contract/);
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(panel).toHaveCount(0);

        // The fixture renders after i18n sets the document direction for the selected language.
        await page.evaluate(
          ({ dir, zoom }) => {
            document.documentElement.dir = dir;
            document.documentElement.style.fontSize = `${zoom}%`;
          },
          { dir, zoom: PAGE_ZOOM_MIN }
        );
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await graph.scrollIntoViewIfNeeded();

        const { x, y, direction, rootDir, stable } = await graph.evaluate(async (button, aim) => {
          const header = button.parentElement!;
          const measure = () => ({
            row: header.getBoundingClientRect(),
            box: button.getBoundingClientRect(),
            direction: getComputedStyle(header).direction,
            rootDir: document.documentElement.dir,
          });
          const first = measure();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const second = measure();
          const { row, box, direction, rootDir } = second;
          const rtl = direction === 'rtl';
          const graphEnd = rtl ? box.left : box.right;
          const rowEnd = rtl ? row.left : row.right;
          const x = {
            'graph-inline-end': rtl ? Math.ceil(graphEnd + 1) : Math.floor(graphEnd - 1),
            'gutter-mid': Math.round((graphEnd + rowEnd) / 2),
            'gutter-inline-end': rtl ? Math.ceil(rowEnd + 1) : Math.floor(rowEnd - 1),
          }[aim];
          return {
            x,
            y: Math.round(box.top + box.height / 2),
            direction,
            rootDir,
            stable: JSON.stringify(first) === JSON.stringify(second),
          };
        }, point);
        expect(rootDir).toBe(dir);
        expect(direction).toBe(dir);
        expect(stable, 'Receipt and Graph bounds stay stable across frames').toBe(true);
        const opensGraph = point === 'graph-inline-end';
        const action = opensGraph ? graph : toggle;
        const cssHit = await action.evaluate(
          (button, { x, y }) => ({
            ownedByAction: document.elementFromPoint(x, y)?.closest('button') === button,
            rootDir: document.documentElement.dir,
            direction: getComputedStyle(button.parentElement!).direction,
          }),
          { x, y }
        );
        expect(cssHit).toEqual({ ownedByAction: true, rootDir: dir, direction: dir });
        const inputs = await action.evaluateHandle((button) => {
          const seen: string[] = [];
          const record = (event: Event) => {
            const hit =
              event.target instanceof Element && event.target.closest('button') === button;
            seen.push(`${event.type}:${String(event.isTrusted && hit)}`);
          };
          document.addEventListener('touchstart', record, true);
          document.addEventListener('click', record, true);
          return seen;
        });
        await page.touchscreen.tap(x, y);
        await expect
          .poll(() => inputs.evaluate((seen) => seen))
          .toEqual(['touchstart:true', 'click:true']);
        await expect(toggle).toHaveAttribute('aria-expanded', opensGraph ? 'false' : 'true');
        await expect(details).toBeVisible({ visible: !opensGraph });
        await expect(panel).toHaveCount(opensGraph ? 1 : 0);
        if (opensGraph) await expect(panel).toBeVisible();
      });
    }
  }
});

test('free-text workflow answers keep Send beside the field until the pane is narrow @webkit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 844 });
  await page.goto('/e2e/fixtures/workflow-run.html?lang=en&layout=stress');
  const question = page.getByRole('region', {
    name: 'Which release note line should be included?',
  });
  const field = question.getByRole('textbox');
  const send = question.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeDisabled();
  await field.fill('Improved the sample export.');
  await expect(send).toBeEnabled();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const fieldWide = (await field.boundingBox())!;
  const sendWide = (await send.boundingBox())!;
  expect(sendWide.y, 'Wide controls share a row').toBeLessThan(fieldWide.y + fieldWide.height);
  expect(fieldWide.x + fieldWide.width, 'Wide field ends before Send').toBeLessThanOrEqual(
    sendWide.x
  );

  await page.setViewportSize({ width: 280, height: 844 });
  const fieldNarrow = (await field.boundingBox())!;
  const sendNarrow = (await send.boundingBox())!;
  const card = (await question.boundingBox())!;
  expect(sendNarrow.y, 'Send wraps below the field').toBeGreaterThanOrEqual(
    fieldNarrow.y + fieldNarrow.height
  );
  expect(Math.max(fieldNarrow.x + fieldNarrow.width, sendNarrow.x + sendNarrow.width)).toBeLessThan(
    card.x + card.width
  );
  await expect(send).toHaveAttribute('type', 'submit');
  await send.click();
  await expect(send).toBeDisabled();
});

test.describe('live workflow action touch ownership', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });

  const openAtZoom = async (page: Page, zoom: number) => {
    await page.goto('/e2e/fixtures/workflow-run.html?lang=en&dir=ltr');
    await expect(page.getByRole('region', { name: 'Run cards' })).toBeVisible();
    await page.locator('html').evaluate((root, value) => {
      root.style.fontSize = `${value}%`;
    }, zoom);
    await expect(page.locator('html')).toHaveCSS('font-size', `${(16 * zoom) / 100}px`);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
  };

  test('submits from the Send root outside the face @webkit', async ({ page }) => {
    await openAtZoom(page, PAGE_ZOOM_MIN);
    const question = page.getByRole('region', {
      name: 'Which release note line should be included?',
    });
    const field = question.getByRole('textbox');
    const send = question.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toBeDisabled();
    await field.fill('Improved the sample export.');
    await expect(send).toBeEnabled();
    const { x, y } = await boxedTouchPoint(send, 'inset-face');
    const submissions = await send.evaluateHandle((node) => {
      if (!(node instanceof HTMLButtonElement) || !node.form) throw new Error('Send needs a form');
      const seen: boolean[] = [];
      node.form.addEventListener('submit', (event) => {
        seen.push(event.isTrusted && event.submitter === node);
      });
      return seen;
    });
    await page.touchscreen.tap(x, y);
    await expect(send).toBeDisabled();
    await expect(field).toBeDisabled();
    expect(await submissions.jsonValue()).toEqual([true]);
    await submissions.dispose();
  });

  const tapEdge = async (target: Locator, edge: 'top' | 'left' | 'right') => {
    await target.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await target.evaluate((node, edge) => {
      const { left, right, top, width, height } = node.getBoundingClientRect();
      const x = { top: left + width / 2, left: Math.ceil(left + 1), right: Math.floor(right - 1) };
      return {
        x: Math.round(x[edge]),
        y: edge === 'top' ? Math.ceil(top + 1) : Math.round(top + height / 2),
        width,
        height,
      };
    }, edge);
    await target.page().touchscreen.tap(x, y);
    return { width, height };
  };

  for (const width of [320, 390]) {
    test(`keeps disabled Stop and Graph taps separate at ${width}px and 150% LTR @webkit`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await openAtZoom(page, PAGE_ZOOM_MAX);
      const title = 'Audit the sample module';
      const run = page
        .getByRole('region', { name: 'Run cards' })
        .getByRole('region', { name: title, exact: true });
      const graph = run.getByRole('button', { name: 'Graph', exact: true });
      const stop = run.getByRole('button', { name: 'Stop', exact: true });
      const panel = page.getByTestId('workflow-panel');
      const close = panel.getByRole('button', { name: 'Close', exact: true });
      await tapEdge(graph, 'top');
      await expect(panel).toHaveAttribute('aria-label', title);
      await expect(stop).toBeEnabled();
      await close.press('Enter');
      await expect(panel).toHaveCount(0);
      const stopBox = await tapEdge(stop, 'left');

      const stopping = run.getByRole('button', { name: 'Stopping…', exact: true });
      await expect(stopping).toHaveJSProperty('disabled', true);
      await expect(panel).toHaveCount(0);
      const inputs = await stopping.evaluateHandle((node) => {
        const contacts: boolean[] = [];
        const strayClicks: string[] = [];
        const abort = new AbortController();
        const options = { capture: true, signal: abort.signal };
        const owner = (event: Event) =>
          event.target instanceof Element
            ? event.target.closest('button, a[href], input, textarea, select, summary, [role="button"]')
            : null;
        const record = (event: Event) => {
          const control = owner(event);
          if (event.type === 'touchstart') contacts.push(event.isTrusted && control === node);
          else if (control && control !== node) strayClicks.push(control.textContent?.trim() ?? '');
        };
        document.addEventListener('touchstart', record, options);
        document.addEventListener('click', record, options);
        return { contacts, strayClicks, finish: () => abort.abort() };
      });
      await tapEdge(stopping, 'left');
      const observed = await inputs.evaluate(async ({ contacts, strayClicks, finish }) => {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
        finish();
        return { contacts, strayClicks };
      });
      await inputs.dispose();
      expect.soft(observed.contacts, 'trusted first contact on disabled Stop').toEqual([true]);
      expect.soft(observed.strayClicks, 'no compatibility click on another control').toEqual([]);
      // Still check the deliberate Graph hit if the disabled tap opened it by mistake.
      const opened = await panel.count();
      expect.soft(opened, 'disabled tap must not open Graph').toBe(0);
      if (opened) await close.press('Enter');
      await expect(panel).toHaveCount(0);
      await expect(stopping).toBeDisabled();
      await tapEdge(graph, 'right');
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('aria-label', title);
      await expect(stopping).toBeDisabled();
      await close.press('Enter');
      expect.soft(stopBox.width, 'enabled Stop root width').toBeGreaterThanOrEqual(44);
      expect.soft(stopBox.height, 'enabled Stop root height').toBeGreaterThanOrEqual(44);
      await boxedTouchPoint(stopping);
      await expectNoCompetingHits(graph.or(stopping));
    });
  }
});

test('keeps crowded live headers and a 12-run German shelf readable at phone width', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/e2e/fixtures/workflow-run.html?lang=de&layout=stress');

  const shelfToggle = page.getByRole('button', { name: /12 Workflows/ });
  const count = shelfToggle.getByText('12 Workflows', { exact: true });
  const status = shelfToggle.getByText('Alle abgeschlossen', { exact: true });
  await expect(status).toBeVisible();
  await expect(shelfToggle.getByText('+4', { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const countBox = (await count.boundingBox())!;
  const statusBox = (await status.boundingBox())!;
  expect
    .soft(countBox.x + countBox.width, 'shelf count ends before the status pill')
    .toBeLessThanOrEqual(statusBox.x);
  const sender = shelfToggle.getByTitle('Sample Automation Agent', { exact: true });
  await expect(sender).toBeVisible();
  expect.soft(await sender.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  const live = page.locator('[data-workflow-run-status="running"]');
  for (const text of ['Audit the sample module', 'audit-module', 'Versuch 2', 'Großer Lauf']) {
    const label = live.getByText(text, { exact: true });
    await expect(label).toBeVisible();
    expect
      .soft(
        await label.evaluate((el) => el.scrollWidth <= el.clientWidth),
        `${text} is not clipped`
      )
      .toBe(true);
  }
  const segments = live.locator('[data-workflow-run-progress] > span');
  await expect(segments).toHaveCount(2);
  await expect.soft(segments.nth(1)).toHaveCSS('animation-name', 'none');
  await expectNoOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath('workflow-run-crowded-phone.png'),
    fullPage: true,
  });

  await page.emulateMedia({ forcedColors: 'active' });
  const progress = live.getByRole('progressbar');
  await expect(progress).toHaveCSS('outline-style', 'solid');
  const trackColor = await progress.evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const segment of await segments.all()) {
    await expect(segment).not.toHaveCSS('background-color', trackColor);
  }
});

test('keeps a dark Arabic workflow shelf and open phases within the phone viewport', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/fixtures/workflow-run.html?lang=ar&theme=dark');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const live = page.locator('[data-workflow-run-status="running"]');
  const statusStrip = live.locator('[data-workflow-live-status]');
  await expect(statusStrip).toHaveCSS('border-left-width', '0px');
  await expect(statusStrip).not.toHaveCSS('border-right-width', '0px');
  const phases = live.locator('summary');
  await expect(phases.locator('svg')).toHaveCSS('transition-property', 'none');
  await phases.click();
  await expect(live.getByTitle('Audit', { exact: true })).toBeVisible();
  await page.locator('[data-workflow-run-shelf]').getByRole('button').click();
  await expectNoOverflow(page);
  await page.screenshot({
    path: testInfo.outputPath('workflow-run-cards-rtl-dark.png'),
    fullPage: true,
  });
});

test('keeps the selected receipt visible after closing Find in the phone timeline', async ({
  context,
  page,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable homeserver is not running');
  await page.setViewportSize({ width: 390, height: 844 });
  const { agent, roomId, rootId } = await openPanelRoom(context, page);
  const phase = 'SamplePhaseName'.repeat(24);
  let selectedEventId: string | undefined;
  for (const index of [1, 2, 3, 4]) {
    const content = workflowContent(index, 'completed', null);
    // Send in order so the selected second run leaves two consecutive runs to regroup.
    // eslint-disable-next-line no-await-in-loop
    const id = await sendRoomMessage(DISPOSABLE_HOMESERVER, agent.accessToken, roomId, {
      ...content,
      [WORKFLOW_RUN_CONTENT_KEY]: { ...content[WORKFLOW_RUN_CONTENT_KEY], phases: [phase] },
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
    if (index === 2) selectedEventId = id;
  }

  const shelf = page.locator('[data-workflow-run-shelf]');
  const shelfToggle = shelf.getByRole('button', { name: /4 workflows/ });
  await expect(shelfToggle).toHaveAttribute('aria-expanded', 'false');
  await expectNoOverflow(page);
  await shelfToggle.click();

  const selected = page.locator(`[data-message-id="${selectedEventId}"]`);
  const receiptToggle = selected.getByRole('button', { name: /Example workflow 2/ });
  await expect(receiptToggle).toBeVisible();
  const label = shelfToggle.getByText('4 workflows', { exact: true });
  const receiptBox = (await receiptToggle.boundingBox())!;
  const headerLabel = (await label.boundingBox())!;
  expect(receiptBox.x).toBeLessThan(headerLabel.x);
  await receiptToggle.click();
  await selected.getByText('1 phase', { exact: true }).click();
  await expect(selected.getByTitle(phase)).toBeVisible();
  await selected.hover();
  const toolbar = selected.locator('[data-message-toolbar]');
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect(toolbar.locator('time')).toBeInViewport({ ratio: 1 });
  await expectNoOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('expanded-workflow-shelf-phone.png') });
  await shelfToggle.click();

  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('search', { name: 'Find in conversation' });
  const query = find.getByRole('searchbox');
  await query.fill('Example workflow 2');
  await expect(find.getByText(/1 of 1/)).toBeVisible();
  await expect(shelf).toHaveCount(0);
  await expect(selected).toBeInViewport();
  await query.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(shelf.getByRole('button', { name: /2 workflows/ })).toBeVisible();
  await expect(selected).toBeInViewport();
  await expect(receiptToggle).toBeVisible();
});
