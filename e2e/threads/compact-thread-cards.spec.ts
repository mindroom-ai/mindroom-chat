import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { ALL_THEME_NAMES } from '../../src/app/preferences/themeNames';

const cardGeometry = (page: Page) =>
  page.locator('[data-thread-root-id]').evaluateAll((cards) =>
    cards.map((card) => {
      const rect = (element: Element | null) => element!.getBoundingClientRect();
      const style = getComputedStyle(card);
      const contentLeft =
        rect(card).left +
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.paddingLeft);
      const contentRight =
        rect(card).right -
        Number.parseFloat(style.borderRightWidth) -
        Number.parseFloat(style.paddingRight);
      const [titleRow, previewRow] = Array.from(card.children);
      const title = titleRow!.firstElementChild!;
      const preview = previewRow!.firstElementChild!;
      const metadata = card.querySelector('[data-compact-card-metadata="true"]');
      const menu = card.parentElement!.querySelector('[aria-label="More options"]');
      return {
        contentLeft,
        contentRight,
        titleLeft: rect(title).left,
        previewLeft: rect(preview).left,
        previewRight: rect(preview).right,
        previewHasCount: previewRow!.querySelector('[data-compact-card-reply-count]') !== null,
        metadataCenter: (rect(metadata).top + rect(metadata).bottom) / 2,
        menuCenter: (rect(menu).top + rect(menu).bottom) / 2,
      };
    })
  );

const openColumns = async (page: Page, flag: string) => {
  await page.setViewportSize({ width: 1240, height: 840 });
  await page.goto(`/e2e/fixtures/compact-thread-cards.html?${flag}=1`);
};

test('a long trigger cannot push the approval icon out of a crowded Working column', async ({
  page,
}) => {
  await openColumns(page, 'waitingColumn');
  // A desktop board squeezed by the sidebar fits three 280px columns and two 10px gaps.
  await page.addStyleTag({ content: '[data-compact-columns-board] { max-inline-size: 860px; }' });
  const working = page.locator('[data-compact-column="working"]');
  await expect(working).toHaveCSS('width', '280px');
  const card = working.locator('[data-thread-root-id="$thread-24"]');
  await expect(card).toHaveAccessibleName(/Waiting for approval/);
  const pill = card.locator('[data-compact-card-waiting-badge="approval"]');
  const geometry = await pill.evaluate((badge) => {
    const row = badge.closest('[data-compact-card-metadata]')!.getBoundingClientRect();
    const icon = badge.querySelector('svg')!;
    const rect = icon.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      iconWidth: rect.width,
      iconOnFirstLine: rect.top >= row.top && rect.bottom <= row.bottom,
      iconPainted: badge.contains(hit),
    };
  });
  expect(geometry).toEqual({ iconWidth: 12, iconOnFirstLine: true, iconPainted: true });
  expect(
    await pill.locator(':scope > span').evaluate((el) => el.scrollWidth > el.clientWidth)
  ).toBe(true);
  const triggerText = card
    .locator('[data-thread-triggers="true"]')
    .getByText('Watch for new release notes in the documentation project');
  expect(await triggerText.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
});

const jumpToBottom = (column: Locator) =>
  column.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });

test('long Columns have their full native range and keep only a window of mixed-height cards', async ({
  page,
}) => {
  await openColumns(page, 'longColumns');
  const column = page.locator('[data-compact-column-body="done"]');
  const cards = column.locator('[data-thread-root-id]');
  const first = column.locator('[data-thread-root-id="$thread-100"]');
  const last = column.locator('[data-thread-root-id="$thread-1299"]');
  const header = page.locator('[data-compact-column-header="done"]');
  const bottomDistance = () =>
    column.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect(first).toBeInViewport();
  const initialExtent = await column.evaluate((el) => el.scrollHeight);
  expect(initialExtent).toBeGreaterThan(90_000);
  expect(await cards.count()).toBeLessThan(32);

  // One native scrollbar jump, not a succession of jumps to artificial bottoms.
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
  expect(await cards.count()).toBeLessThan(32);
  await expect(first).toHaveCount(0);

  await header.click();
  await page.locator('[data-compact-column-rail="done"]').click();
  await expect(last).toBeInViewport({ ratio: 0.98 });
  // Native jumps back through a mostly unvisited column must still paint cards at each stop.
  const painted = await column.evaluate(async (el) => {
    const result: number[] = [];
    for (const fraction of [0.8, 0.24, 0.63, 0.1, 0]) {
      el.scrollTop = fraction * el.scrollHeight;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      );
      const viewport = el.getBoundingClientRect();
      result.push(
        [...el.querySelectorAll('[data-thread-root-id]')].filter((card) => {
          const { top, bottom } = card.getBoundingClientRect();
          return top < viewport.bottom && bottom > viewport.top;
        }).length
      );
    }
    return result;
  });
  expect(Math.min(...painted)).toBeGreaterThan(3);
  await expect(first).toBeInViewport();
  await expect(last).toHaveCount(0);

  // Key navigation uses the logical order, including cards that have no DOM yet.
  await first.focus();
  await page.keyboard.press('End');
  await expect(last).toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.locator('[data-thread-root-id="$thread-24"]')).toBeFocused();

  // Scrolling leaves the focused card mounted. Tab crosses the intervening unmounted cards.
  await column.evaluate((el) => {
    el.scrollTop = 0;
  });
  await first.focus();
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect(first).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(column.locator('[data-thread-root-id="$thread-101"]')).toBeFocused();
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await header.focus();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();

  // Page Zoom changes both the estimates and the natural size of mounted cards.
  await header.focus();
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await page.setViewportSize({ width: 480, height: 840 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '9px';
  });
  await expect
    .poll(() => column.evaluate((el) => el.scrollHeight))
    .toBeLessThan(initialExtent * 0.65);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
  expect(await cards.count()).toBeLessThan(40);
});

test(
  'Columns focus the thread button above a live call taller than the viewport',
  { tag: '@webkit' },
  async ({ page, browserName }) => {
    await openColumns(page, 'shortColumn');
    const column = page.locator('[data-compact-column-body="needsYou"]');
    const first = column.locator('[data-thread-root-id="$thread-0"]');
    const call = column.locator('[data-scroll-anchor="$thread-1"]');
    const thread = call.locator('[data-thread-root-id]');
    await expect(call.getByRole('button', { name: 'Join live call' })).toBeAttached();
    const viewportHeight = await column.evaluate((el) => el.clientHeight);
    expect((await call.boundingBox())!.height).toBeGreaterThan(viewportHeight);
    expect((await thread.boundingBox())!.height).toBeLessThan(viewportHeight);
    await first.focus();
    await page.keyboard.press('ArrowDown');
    await expect(thread).toBeFocused();
    await expect(thread).toBeInViewport({ ratio: 0.98 });

    const last = column.locator('[data-thread-root-id="$thread-23"]');
    const nextHeader = page.locator('[data-compact-column-header="working"]');
    await expect(last).toHaveCount(0);
    await nextHeader.focus();
    const option = browserName === 'webkit' ? 'Alt+' : '';
    await page.keyboard.press(`${option}Shift+Tab`);
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 0.98 });
    await page.keyboard.press(`${option}Tab`);
    await expect(nextHeader).toBeFocused();
  }
);

test(
  'a pushed Columns link reveals the thread above a tall live call',
  { tag: '@webkit' },
  async ({ page }) => {
    await openColumns(page, 'shortColumn');
    const column = page.locator('[data-compact-column-body="needsYou"]');
    const thread = column.locator('[data-thread-root-id="$thread-1"]');
    const header = page.locator('[data-compact-column-header="needsYou"]');
    await header.focus();
    await thread.evaluate((card) => {
      const body = card.closest<HTMLElement>('[data-compact-column-body]')!;
      body.scrollTop += card.getBoundingClientRect().top - body.getBoundingClientRect().top + 20;
    });
    await expect(thread).toBeInViewport();
    await expect(thread).not.toBeInViewport({ ratio: 0.98 });

    await page
      .getByRole('button', { name: 'Show linked thread' })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(thread).toBeInViewport({ ratio: 0.98 });
    await expect(header).toBeFocused();
  }
);

test(
  'Columns Option+Tab follows retained focus across gaps',
  { tag: '@webkit' },
  async ({ page }) => {
    await openColumns(page, 'longColumns');
    const column = page.locator('[data-compact-column-body="done"]');
    const card = (id: number) => column.locator(`[data-thread-root-id="$thread-${id}"]`);
    await card(100).focus();
    await jumpToBottom(column);
    await expect(card(1299)).toBeInViewport({ ratio: 0.98 });
    await expect(card(100)).toBeFocused();
    await expect(card(101)).toHaveCount(0);
    await page.keyboard.press('Alt+Tab');
    await expect(card(101)).toBeFocused();

    await jumpToBottom(column);
    await card(1299).focus();
    await column.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(card(100)).toBeInViewport();
    await expect(card(1299)).toBeFocused();
    await expect(card(1298)).toHaveCount(0);
    await page.keyboard.press('Alt+Shift+Tab');
    await expect(card(1298)).toBeFocused();
  }
);

test(
  'Columns Tab reaches actions on a broken card, even across a gap',
  { tag: '@webkit' },
  async ({ page, browserName }) => {
    await openColumns(page, 'brokenColumn');
    const column = page.locator('[data-compact-column-body="done"]');
    const card = (id: number) => column.locator(`[data-thread-root-id="$thread-${id}"]`);
    const shell = column.locator('[data-scroll-anchor="$thread-101"]');
    const pin = shell.locator('[data-compact-thread-pin]');
    const menu = shell.locator('[data-compact-thread-more]');
    const option = browserName === 'webkit' ? 'Alt+' : '';
    await expect(pin).toBeVisible();
    await card(100).focus();
    await page.keyboard.press(`${option}Tab`);
    await expect(pin).toBeFocused();

    for (const [id, key, action] of [
      [100, 'Tab', pin],
      [102, 'Shift+Tab', menu],
    ] as const) {
      await card(id).focus();
      await jumpToBottom(column);
      await expect(shell).toHaveCount(0);
      await expect(card(id)).toBeFocused();
      await page.keyboard.press(`${option}${key}`);
      await expect(action).toBeFocused();
      await expect(action).toBeInViewport();
    }
  }
);

test(
  'a Columns deep link stays visible after the destination window is measured',
  { tag: '@webkit' },
  async ({ page }) => {
    await openColumns(page, 'columnLink');
    const column = page.locator('[data-compact-column-body="done"]');
    const before = column.locator('[data-thread-root-id="$thread-699"]');
    const target = column.locator('[data-thread-root-id="$thread-700"]');
    await expect(before).toBeAttached();
    // Wait for the neighbouring wrapped card's measured height to be reflected in placement.
    await expect
      .poll(async () => {
        const preceding = await before.boundingBox();
        const destination = await target.boundingBox();
        return preceding && destination ? destination.y - (preceding.y + preceding.height) : -1;
      })
      .toBeCloseTo(4, 0);
    await expect(target).toBeInViewport({ ratio: 0.98 });
  }
);

test('a cold Columns reload restores the bottom', { tag: '@webkit' }, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openColumns(page, 'coldColumn');
  const column = page.locator('[data-compact-column-body="done"]');
  const last = column.locator('[data-thread-root-id="$thread-1299"]');
  const remaining = () => column.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  // Measure the prefix in native-sized steps before the cold mount loses those sizes.
  await column.evaluate(async (el) => {
    const step = Math.floor((el.clientHeight * 2) / 3);
    const budget = Math.ceil((el.scrollHeight * 1.25) / step);
    for (let i = 0; i < budget && el.scrollHeight - el.clientHeight - el.scrollTop > 1; i += 1) {
      el.scrollTop += step;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }
    el.scrollTop = el.scrollHeight;
  });
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect
    .poll(() =>
      column.evaluate((el) => {
        const saved = sessionStorage.getItem('column-viewport');
        const panel =
          saved && JSON.parse(saved).panels.find(({ id }: { id: string }) => id === 'done');
        return !!panel?.row && panel.top === el.scrollTop;
      })
    )
    .toBe(true);

  await page.reload();
  await last.waitFor({ state: 'attached' });
  // Inspect the settled frame, not the first paint against estimates.
  await column.evaluate(async () => {
    for (let i = 0; i < 12; i += 1) await new Promise(requestAnimationFrame);
  });
  await expect(last).toBeInViewport({ ratio: 0.98 });
  // The column treats a gap of up to two pixels as the end.
  await expect.poll(remaining).toBeLessThanOrEqual(2);
});

test(
  'Page Zoom keeps the reading point inside a tall Columns card',
  { tag: '@webkit' },
  async ({ page }) => {
    await openColumns(page, 'shortColumn');
    const call = page.locator('[data-scroll-anchor="$thread-1"]');
    const position = (place = false) =>
      call.evaluate((node, place) => {
        const tile = node.closest<HTMLElement>('[data-index]')!;
        const body = tile.closest<HTMLElement>('[data-compact-column-body]')!;
        const { top, height } = tile.getBoundingClientRect();
        const within = body.getBoundingClientRect().top - top;
        if (place) body.scrollTop += height / 2 - within;
        return within / height;
      }, place);
    await position(true);
    await expect.poll(() => position()).toBeCloseTo(0.5, 1);
    const card = call.locator('[data-thread-root-id]');
    const height = (await card.boundingBox())!.height;
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '22px';
    });
    await expect.poll(async () => (await card.boundingBox())!.height).toBeGreaterThan(height * 1.2);
    await expect.poll(() => position()).toBeCloseTo(0.5, 1);
  }
);

test('a new first card appears without shifting a long column away from the top', async ({
  page,
}) => {
  await openColumns(page, 'columnArrivals');
  const column = page.locator('[data-compact-column-body="needsYou"]');
  await expect(column.locator('[data-thread-root-id="$thread-100"]')).toBeInViewport();
  await page.getByRole('button', { name: 'Receive a new card' }).click();
  const incoming = column.locator('[data-thread-root-id="$thread-99"]');
  await expect(incoming).toBeInViewport({ ratio: 0.98 });
  expect(await column.evaluate((el) => el.scrollTop)).toBe(0);
});

test('a live insertion keeps an offscreen focused card without moving the reader', async ({
  page,
}) => {
  await openColumns(page, 'columnArrivals');
  const column = page.locator('[data-compact-column-body="needsYou"]');
  const first = column.locator('[data-thread-root-id="$thread-100"]');
  const last = column.locator('[data-thread-root-id="$thread-1299"]');
  await page.locator('[data-compact-column-header="needsYou"]').focus();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect(first).not.toBeInViewport();
  await expect(first).toBeFocused();

  const arrival = page.getByRole('button', { name: 'Receive a new card' });
  // A live arrival does not take focus the way a user click on the fixture control would.
  await arrival.evaluate((button: HTMLButtonElement) => button.click());
  await expect(arrival).toBeDisabled();
  await expect(first).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.98 });
});

test('a parked Space column adopts Page Zoom on Back', async ({ page }) => {
  // This pane is wide enough for Columns at both zoom levels.
  await page.setViewportSize({ width: 620, height: 840 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html?spaceColumns=1');
  const column = page.locator('[data-compact-column-body="done"]');
  const first = column.locator('[data-thread-root-id="$thread-100"]');
  const last = column.locator('[data-thread-root-id="$thread-1299"]');
  await expect(first).toBeInViewport();
  const initialExtent = await column.evaluate((el) => el.scrollHeight);
  expect(initialExtent).toBeGreaterThan(65_000);
  await first.click();
  await expect(column).toBeHidden();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '9px';
  });
  const back = page.getByRole('button', { name: 'Back to Space threads' });
  await back.click();
  await expect(first).toBeInViewport();
  await expect
    .poll(() => column.evaluate((el) => el.scrollHeight))
    .toBeLessThan(initialExtent * 0.88);
  await jumpToBottom(column);
  await expect(last).toBeInViewport({ ratio: 0.98 });
  const savedTop = await column.evaluate((el) => el.scrollTop);
  await last.click();
  await expect(column).toBeHidden();
  await back.click();
  await expect(last).toBeInViewport({ ratio: 0.98 });
  await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBeCloseTo(savedTop, 0);
});

test('compact cards give the title and preview the full width on a phone', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html');
  await page.locator('body[data-fixture-ready="true"]').waitFor();

  const cards = await cardGeometry(page);
  expect(cards).toHaveLength(6);
  cards.forEach((card) => {
    // No reserved unread gutter: title and preview start at the content edge.
    expect(Math.abs(card.titleLeft - card.contentLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(card.previewLeft - card.contentLeft)).toBeLessThanOrEqual(1);
    // Neither the reply count nor the touch menu button narrows the preview.
    expect(card.previewHasCount).toBe(false);
    expect(Math.abs(card.previewRight - card.contentRight)).toBeLessThanOrEqual(1);
    // The menu button sits on the last row.
    expect(Math.abs(card.menuCenter - card.metadataCenter)).toBeLessThanOrEqual(1);
  });

  // Unread threads are marked by an accent edge, not a dot.
  const unread = page.locator('[data-thread-unread="true"]');
  await expect(unread).toHaveCount(2);
  await expect(unread.first()).not.toHaveCSS('box-shadow', 'none');
  await expect(page.locator('[data-thread-root-id]:not([data-thread-unread])').first()).toHaveCSS(
    'box-shadow',
    'none'
  );
  await page.screenshot({ path: testInfo.outputPath('compact-thread-cards-phone.png') });

  // A resolver name wider than the row ends in an ellipsis inside the card, on the row's shown line.
  const byline = await page
    .locator('[data-compact-card-resolution-byline="true"] span')
    .last()
    .evaluate((label) => {
      label.textContent = `Resolved by ${'A very long display name '.repeat(6)}`;
      const card = label.closest<HTMLElement>('[data-thread-root-id]')!;
      const style = getComputedStyle(card);
      const row = card
        .querySelector('[data-compact-card-metadata="true"]')!
        .getBoundingClientRect();
      const labelBox = label.getBoundingClientRect();
      return {
        onShownLine: labelBox.top >= row.top - 1 && labelBox.bottom <= row.bottom + 1,
        clipped: label.scrollWidth > label.clientWidth,
        textOverflow: getComputedStyle(label).textOverflow,
        labelRight: label.getBoundingClientRect().right,
        contentRight:
          card.getBoundingClientRect().right -
          Number.parseFloat(style.borderRightWidth) -
          Number.parseFloat(style.paddingRight),
      };
    });
  expect(byline.onShownLine).toBe(true);
  expect(byline.clipped).toBe(true);
  expect(byline.textOverflow).toBe('ellipsis');
  expect(byline.labelRight).toBeLessThanOrEqual(byline.contentRight);
});

test('desktop card titles stand out without taking more height per line', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html');
  const card = page.locator('[data-thread-root-id]').first();
  const title = card.locator(':scope > div').first().locator('[title]').first();
  // Keep the same title long enough to be clamped at both widths.
  await title.evaluate((element) => {
    element.textContent = `${element.textContent} `.repeat(24);
  });

  const measure = () =>
    title.evaluate((element) => {
      const style = getComputedStyle(element);
      const card = element.closest('[data-thread-root-id]')!;
      const preview = getComputedStyle(card.querySelector('[data-compact-card-preview]')!);
      const lineHeight = parseFloat(style.lineHeight);
      return {
        titleSize: parseFloat(style.fontSize),
        previewSize: parseFloat(preview.fontSize),
        weight: Number(style.fontWeight),
        lineHeight,
        shownLines: element.getBoundingClientRect().height / lineHeight,
        clipped: element.scrollHeight > element.clientHeight + 1,
      };
    });
  const phone = await measure();
  await page.setViewportSize({ width: 1440, height: 900 });
  const desktop = await measure();

  expect(desktop.titleSize - desktop.previewSize).toBeCloseTo(2);
  expect(desktop.weight).toBe(600);
  expect(phone.titleSize).toBeCloseTo(phone.previewSize);
  expect(phone.weight).toBeLessThan(desktop.weight);
  expect(desktop.lineHeight).toBeCloseTo(phone.lineHeight);
  for (const layout of [phone, desktop]) {
    expect(layout.shownLines).toBeCloseTo(2);
    expect(layout.clipped).toBe(true);
  }
});

test('provider badges fit at the trailing avatar corner on a 375px phone in either direction', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html');
  const cards = page.locator('[data-thread-root-id]');
  const badge = '[data-compact-card-model-badge="true"]';
  await expect(cards.nth(0).locator(badge)).toHaveAttribute('data-model-provider', 'anthropic');
  await expect(cards.nth(1).locator(badge)).toHaveCount(1);
  await expect(cards.nth(2).locator(badge)).toHaveAttribute('data-model-provider', 'openai');
  await expect(cards.nth(3).locator(badge)).toHaveCount(0);

  for (const dir of ['ltr', 'rtl']) {
    await page.evaluate((direction) => {
      document.documentElement.dir = direction;
    }, dir);
    const corners = await cards
      .nth(2)
      .locator(badge)
      .evaluate((mark, direction) => {
        const frame = mark.parentElement!.getBoundingClientRect();
        const badgeBox = mark.getBoundingClientRect();
        const card = mark.closest('[data-thread-root-id]')!.getBoundingClientRect();
        return {
          width: badgeBox.width,
          overhang: direction === 'rtl' ? frame.left - badgeBox.left : badgeBox.right - frame.right,
          clearance: card.bottom - badgeBox.bottom,
        };
      }, dir);
    expect(corners.width).toBeCloseTo(14);
    expect(corners.overhang).toBeCloseTo(2);
    expect(corners.clearance).toBeGreaterThan(2);
  }
});

// Three writers, tags and a plugin's pull request chips on each card once squeezed the tags to
// blank ovals and pushed the reply count under the menu button.
test("a phone card's last row shows each mark whole or not at all, clear of the menu", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html?crowded=1&theme=dark');
  await page.locator('body[data-fixture-ready="true"]').waitFor();

  const cards = await page.locator('[data-thread-root-id]').evaluateAll((cards) =>
    cards.map((card) => {
      const metadata = card.querySelector('[data-compact-card-metadata="true"]')!;
      const row = metadata.getBoundingClientRect();
      const count = card.querySelector('[data-compact-card-reply-count]')!.getBoundingClientRect();
      const menu = card
        .parentElement!.querySelector('[aria-label="More options"]')!
        .getBoundingClientRect();
      const marks = Array.from(
        metadata.querySelectorAll('.thread-tag-pill, [data-fixture-plugin-chips]')
      ).map((mark) => {
        const rect = mark.getBoundingClientRect();
        // Shown means painted: a mark on the hidden line is clipped, so its middle hits the card.
        const hit = document.elementFromPoint(
          (rect.left + rect.right) / 2,
          (rect.top + rect.bottom) / 2
        );
        // A tag clips its label, not its pill; the plugin's chips clip their group.
        const clipper = mark.matches('.thread-tag-pill') ? mark.firstElementChild! : mark;
        return {
          plugin: mark.matches('[data-fixture-plugin-chips]'),
          inRow: rect.top >= row.top - 1 && rect.bottom <= row.bottom + 1,
          shown: hit !== null && mark.contains(hit),
          squeezed: clipper.scrollWidth > clipper.clientWidth + 1,
          right: rect.right,
        };
      });
      const scheduled = card.querySelector('[aria-label^="Next task"]') !== null;
      return { countRight: count.right, menuLeft: menu.left, marks, scheduled };
    })
  );
  expect(cards).toHaveLength(5);
  cards.forEach(({ countRight, menuLeft, marks }) => {
    expect(countRight).toBeLessThan(menuLeft);
    marks.forEach((mark) => {
      // Only a mark on the row's line is painted.
      expect(mark.shown).toBe(mark.inRow);
      if (!mark.shown) return;
      expect(mark.squeezed).toBe(false);
      expect(mark.right).toBeLessThan(countRight);
    });
  });
  // The pull request chips come first, so each card keeps them, but for one whose long schedule
  // leaves no room: the marks give way before the stats.
  cards
    .filter(({ scheduled }) => !scheduled)
    .forEach(({ marks }) =>
      expect(marks.filter((mark) => mark.plugin).map((mark) => mark.shown)).toEqual([true])
    );
  expect(cards.filter(({ scheduled }) => scheduled)).toHaveLength(1);
  // No keyboard on a phone, so Find anything names no shortcut.
  await expect(page.getByRole('button', { name: 'Find anything' }).locator('kbd')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('compact-thread-cards-crowded-phone.png') });
});

type TouchPoint = { x: number; y: number };
const dragTouch = async (touch: CDPSession, points: TouchPoint[], { release = true } = {}) => {
  const [first, ...rest] = points;
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ ...first!, id: 1 }],
  });
  for (const point of rest) {
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ ...point, id: 1 }],
    });
  }
  if (release) await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};

const dragPath = (from: TouchPoint, dx: number, dy: number) =>
  Array.from({ length: 9 }, (_, step) => ({
    x: from.x + (dx * step) / 8,
    y: from.y + (dy * step) / 8,
  }));

test.describe('compact card swipe', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 500 } });

  test('the card list holds the one touch-action, and nothing in a card has its own', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    // One on every card costs WebKit on iOS a touch region a card (CompactCardSwipe.css.ts).
    const list = page.locator('[data-compact-room-view="true"] > div').first();
    await expect(list).toHaveCSS('touch-action', 'pan-y pinch-zoom');
    await expect(list.locator('[data-thread-root-id]')).toHaveCount(6);
    expect(
      await list.evaluate(
        (element) =>
          [...element.querySelectorAll('*')].filter(
            (child) => getComputedStyle(child).touchAction !== 'auto'
          ).length
      )
    ).toBe(0);
  });

  test('a touch swipe toward the start resolves a card and leaves taps and scrolling alone', async ({
    page,
  }, testInfo) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const touch = await page.context().newCDPSession(page);
    const card = page.locator('[data-thread-root-id="$thread-2"]');
    const bounds = await card.boundingBox();
    if (!bounds) throw new Error('Card has no bounds');
    const y = bounds.y + bounds.height / 2;
    const across = (fromX: number, toX: number, atY = y) =>
      Array.from({ length: 9 }, (_, step) => ({ x: fromX + ((toX - fromX) * step) / 8, y: atY }));
    const notResolved = async () => {
      await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
      await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    };

    // A short swipe springs back.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + bounds.width - 90));
    await notResolved();

    // A touch that starts at the screen edge belongs to the edge swipe.
    await dragTouch(touch, across(385, 150));
    await notResolved();

    // Past the threshold the strip arms; letting go resolves the card.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + 60), { release: false });
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveAttribute(
      'data-armed',
      'true'
    );
    await page.screenshot({ path: testInfo.outputPath('compact-card-swipe-armed.png') });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(card).toHaveAttribute('data-attention-state', 'resolved');
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toHaveAttribute('data-opened-thread');

    // The same swipe on a resolved card reopens it.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + 60));
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');

    // A vertical drag still scrolls the list and resolves nothing.
    const view = page.locator('[data-compact-room-view="true"]');
    await view.evaluate((element) => {
      element.style.height = '300px';
    });
    const box = await view.boundingBox();
    if (!box) throw new Error('View has no bounds');
    await dragTouch(
      touch,
      Array.from({ length: 13 }, (_, step) => ({
        x: box.x + box.width / 2,
        y: box.y + box.height * 0.75 - step * 15,
      }))
    );
    await expect.poll(() => view.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await notResolved();

    // A tap still opens the thread.
    await card.tap();
    await expect(page.locator('body')).toHaveAttribute('data-opened-thread', '$thread-2');
    await touch.detach();
  });

  test('an overflowing Columns board pans from a card in either direction without swiping it', async ({
    page,
  }) => {
    // At 50% zoom, 420px clears the Columns minimum but cannot fit three open columns.
    await page.setViewportSize({ width: 420, height: 500 });
    await page.goto('/e2e/fixtures/compact-thread-cards.html?columns=1');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const board = page.locator('[data-compact-columns-board]');
    const bodies = board.locator('[data-compact-column-body]');
    await expect(bodies).toHaveCount(3);
    const horizontalOverflow = () => board.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(await horizontalOverflow()).toBeGreaterThan(1);
    expect(
      await bodies.evaluateAll((els) => els.map((el) => getComputedStyle(el).touchAction))
    ).toEqual(['auto', 'auto', 'auto']);

    const touch = await page.context().newCDPSession(page);
    const card = board.locator('[data-thread-root-id="$thread-24"]');
    const cardCenter = async (target: Locator) => {
      const box = await target.boundingBox();
      if (!box) throw new Error('Card has no bounds');
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const scrollLeft = () => board.evaluate((el) => el.scrollLeft);
    const swipeAction = board.locator('[data-compact-card-swipe="action"]');

    await dragTouch(touch, dragPath(await cardCenter(card), -145, 0), { release: false });
    await expect.poll(scrollLeft).toBeGreaterThan(0);
    await expect(swipeAction).toHaveCount(0);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const scrolled = await scrollLeft();
    await dragTouch(touch, dragPath(await cardCenter(card), 145, 0));
    await expect.poll(scrollLeft).toBeLessThan(scrolled);
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
    await expect(swipeAction).toHaveCount(0);

    const column = bodies.first();
    expect(await column.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    const box = await column.boundingBox();
    if (!box) throw new Error('Column body has no bounds');
    // Chromium consumes a tap during a fling. Wait for native scrolling to finish before folding.
    await column.evaluate((el) => {
      el.addEventListener('scrollend', () => el.setAttribute('data-scroll-settled', 'true'), {
        once: true,
      });
    });
    await dragTouch(
      touch,
      dragPath({ x: box.x + box.width / 2, y: box.y + box.height * 0.75 }, 0, -150)
    );
    await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(column).toHaveAttribute('data-scroll-settled', 'true');

    // Folding the middle column makes the board fit, so card swipes are available again.
    await board.locator('[data-compact-column-header="working"]').tap();
    await expect(board.locator('[data-compact-column-rail="working"]')).toBeVisible();
    await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
    await expect(column).toHaveCSS('touch-action', 'pan-y pinch-zoom');
    const fittingCard = board.locator('[data-thread-root-id="$thread-25"]');
    await dragTouch(touch, dragPath(await cardCenter(fittingCard), -145, 0));
    await expect(fittingCard).toHaveAttribute('data-attention-state', 'resolved');
    await touch.detach();
  });

  test('a pinch over an armed card resolves nothing', async ({ page }) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const touch = await page.context().newCDPSession(page);
    const card = page.locator('[data-thread-root-id="$thread-2"]');
    const bounds = await card.boundingBox();
    if (!bounds) throw new Error('Card has no bounds');
    const y = bounds.y + bounds.height / 2;
    const swipeFinger = (x: number) => ({ id: 1, x, y });

    // The swipe arms, then that finger holds still while a second one lands away from the card
    // and pinches: the pinch changes the page zoom, and the card lets go of its swipe.
    const start = bounds.x + bounds.width - 30;
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [swipeFinger(start)],
    });
    for (let step = 1; step <= 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [swipeFinger(start + ((bounds.x + 60 - start) * step) / 8)],
      });
    }
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveAttribute(
      'data-armed',
      'true'
    );
    const held = swipeFinger(bounds.x + 60);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [held, { id: 2, x: 200, y: 480 }],
    });
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [held, { id: 2, x: 200, y: 440 }],
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
    await touch.detach();
  });
});

const laterFixture = '/e2e/fixtures/compact-thread-cards.html?later=1';
const beforeLater = process.env.TRIGGER_LATER_BEFORE === '1';
const phonePalettes = new Set(['light', 'dark', 'matcha', 'catppuccinLatte', 'orange']);
const shotPalettes = new Set(['light', 'dark', 'matcha', 'orange']);

for (const theme of ALL_THEME_NAMES) {
  test(`Later card grid: resting, unread and accessible in ${theme}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      beforeLater && !shotPalettes.has(theme),
      'Only the comparison palettes need before shots'
    );
    await page.setViewportSize({ width: phonePalettes.has(theme) ? 390 : 800, height: 920 });
    await page.goto(`${laterFixture}&theme=${theme}`);
    const cards = page.locator('[data-thread-root-id]');
    await expect(cards).toHaveCount(8);
    if (shotPalettes.has(theme)) {
      await page.screenshot({
        path: testInfo.outputPath(`${beforeLater ? 'before' : 'after'}-card-grid-${theme}.png`),
      });
    }
    if (beforeLater) return;

    const neutral = await cards.last().evaluate((card) => getComputedStyle(card).backgroundColor);
    for (const index of [3, 4]) {
      const card = cards.nth(index);
      await expect(card).toHaveCSS('background-color', neutral);
      await expect(card).not.toHaveCSS('box-shadow', 'none');
      await expect(card.locator('[data-compact-card-later-badge]')).toHaveAttribute(
        'data-compact-card-later-badge',
        index === 3 ? 'scheduled' : 'trigger'
      );
    }
    await expect(cards.nth(1)).not.toHaveCSS('background-color', neutral);
    await expect(cards.nth(2)).toHaveCSS(
      'background-color',
      await cards.nth(1).evaluate((card) => getComputedStyle(card).backgroundColor)
    );
    await expect(cards.nth(0).locator('[data-compact-card-later-badge]')).toHaveCount(0);
    await expect(cards.nth(0).locator('[data-thread-snoozed]')).toBeVisible();
    await expect(cards.nth(5).locator('[data-compact-card-resolved-badge]')).toHaveCount(1);
    await expect(cards.nth(5).locator('[data-compact-card-later-badge]')).toHaveCount(0);
    const both = cards.nth(6);
    await expect(both.locator('[data-compact-card-later-badge]')).toHaveAttribute(
      'data-compact-card-later-badge',
      'scheduled'
    );
    await expect(both.getByRole('img', { name: /Next task/ })).toBeVisible();
    await expect(both.locator('[data-thread-triggers]')).toHaveAttribute(
      'title',
      /documentation project/
    );

    // Measure the painted preview after compositing its opacity over the tinted card surface.
    const { previewContrast, badgeContrast } = await cards.nth(2).evaluate((card) => {
      const preview = getComputedStyle(card.querySelector('[data-compact-card-preview]')!);
      const rgb = (color: string) => (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const luminance = (channels: number[]) =>
        channels.reduce((sum, channel, index) => {
          const s = channel / 255;
          return (
            sum +
            ([0.2126, 0.7152, 0.0722][index] ?? 0) *
              (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      const background = rgb(getComputedStyle(card).backgroundColor);
      const alpha = Number(preview.opacity);
      const foreground = rgb(preview.color).map(
        (channel, index) => alpha * channel + (1 - alpha) * (background[index] ?? 0)
      );
      const contrast = (first: number[], second: number[]) => {
        const levels = [luminance(first), luminance(second)];
        return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
      };
      const badge = getComputedStyle(card.querySelector('[data-compact-card-model-badge]')!);
      return {
        previewContrast: contrast(background, foreground),
        badgeContrast: contrast(rgb(badge.backgroundColor), rgb(badge.color)),
      };
    });
    expect(previewContrast).toBeGreaterThanOrEqual(4.5);
    expect(badgeContrast).toBeGreaterThanOrEqual(3);
    for (const index of [0, 1, 5, 7]) {
      const ringMatchesCard = await cards
        .nth(index)
        .evaluate((card) =>
          getComputedStyle(
            card.querySelector('[data-compact-card-model-badge]')!
          ).boxShadow.includes(getComputedStyle(card).backgroundColor)
        );
      expect(ringMatchesCard).toBe(true);
    }
    if (phonePalettes.has(theme)) {
      const { indicatorRight, menuLeft } = await both.evaluate((card) => ({
        indicatorRight: card
          .querySelector('[data-compact-card-reply-count]')!
          .getBoundingClientRect().right,
        menuLeft: card
          .parentElement!.querySelector('[aria-label="More options"]')!
          .getBoundingClientRect().left,
      }));
      expect(indicatorRight).toBeLessThan(menuLeft);
    }
  });
}
