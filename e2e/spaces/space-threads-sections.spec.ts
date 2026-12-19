import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { boxedTouchPoint, expectPageZoom } from '../helpers/hitAreas';

test.use({ viewport: { width: 1100, height: 680 } });

const measureList = (page: Page) =>
  page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-space-threads-list="true"]')!;
    const round = (n: number) => Math.round(n * 100) / 100;
    const rectOf = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: round(r.top), bottom: round(r.bottom), height: round(r.height) };
    };
    const elements = [
      ...scroller.querySelectorAll('[data-compact-section], [data-thread-root-id]'),
    ];
    const items = elements.map((el) => ({
      id: el.getAttribute('data-compact-section') ?? el.getAttribute('data-thread-root-id') ?? '',
      isCard: el.hasAttribute('data-thread-root-id'),
      ...rectOf(el),
    }));
    const rowParents = new Set(
      elements.map((el) =>
        el.hasAttribute('data-compact-section')
          ? el.parentElement
          : el.closest('[data-scroll-anchor]')?.parentElement
      )
    );
    const overlapCount = items.reduce(
      (count, item, i) => count + (i > 0 && items[i - 1]!.bottom > item.top + 1 ? 1 : 0),
      0
    );
    const adjacentCardGaps: number[] = [];
    for (let i = 1; i < items.length; i += 1) {
      const prev = items[i - 1]!;
      const curr = items[i]!;
      if (prev.isCard && curr.isCard) {
        adjacentCardGaps.push(round(curr.top - prev.bottom));
      }
    }
    const sections: Array<{
      id: string;
      header: { top: number; bottom: number; height: number };
      cardsSpan: { top: number; bottom: number; height: number } | null;
    }> = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.isCard) continue;
      const sectionCards: Array<{ top: number; bottom: number; height: number }> = [];
      for (let j = i + 1; j < items.length && items[j]!.isCard; j += 1) {
        const card = items[j]!;
        sectionCards.push({ top: card.top, bottom: card.bottom, height: card.height });
      }
      const first = sectionCards[0];
      const last = sectionCards[sectionCards.length - 1];
      sections.push({
        id: item.id,
        header: { top: item.top, bottom: item.bottom, height: item.height },
        cardsSpan:
          first && last
            ? { top: first.top, bottom: last.bottom, height: round(last.bottom - first.top) }
            : null,
      });
    }
    const cards = items
      .filter((item) => item.isCard)
      .map(({ id, top, bottom, height }) => ({ id, top, bottom, height }));
    return {
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      scrollTop: scroller.scrollTop,
      scrollerRect: rectOf(scroller),
      uniqueParentCount: rowParents.size,
      overlapCount,
      adjacentCardGaps,
      sections,
      firstSixCards: cards.slice(0, 6),
      workingCards: cards.filter((c) => c.id.startsWith('$working-')),
      lastNeedsYouCard: cards.filter((c) => c.id.startsWith('$needs-')).at(-1) ?? null,
    };
  });

const scrollToBottom = (page: Page) =>
  page.locator('[data-space-threads-list="true"]').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });

test('grouped sections stack flat with 4px card gap, zero overlap, and interactive card actions', async ({
  page,
}) => {
  const pageErrors: Error[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  await page.goto('/e2e/fixtures/space-threads-sections.html');
  await expect(page.locator('body')).toHaveAttribute('data-fixture-ready', 'true');
  const list = page.locator('[data-space-threads-list="true"]');
  await expect(list).not.toHaveAttribute('data-cards-pending');
  const topMetrics = await measureList(page);

  const shotsDir = process.env.SPACE_THREADS_SECTIONS_SHOTS;
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    const tag = process.env.SHOTS_TAG ?? 'shot';
    await page.screenshot({ path: path.join(shotsDir, `${tag}-dark.png`) });
    writeFileSync(
      path.join(shotsDir, `${tag}-metrics.json`),
      JSON.stringify(
        {
          scrollHeight: topMetrics.scrollHeight,
          clientHeight: topMetrics.clientHeight,
          overlapCount: topMetrics.overlapCount,
          adjacentCardGaps: topMetrics.adjacentCardGaps,
          sections: topMetrics.sections,
          firstSixCards: topMetrics.firstSixCards,
        },
        null,
        2
      )
    );
    console.log(`[space-threads-sections:${tag}] overlapCount=${topMetrics.overlapCount}`);
  }

  expect(topMetrics.overlapCount).toBe(0);
  expect(topMetrics.uniqueParentCount).toBe(1);
  expect(topMetrics.adjacentCardGaps.length).toBeGreaterThan(0);
  for (const gap of topMetrics.adjacentCardGaps) {
    expect(gap).toBeCloseTo(4, 1);
  }
  expect(topMetrics.scrollHeight).toBeGreaterThan(topMetrics.clientHeight);
  const workingHeader = topMetrics.sections.find((s) => s.id === 'working')!.header;
  expect(topMetrics.lastNeedsYouCard!.bottom).toBeLessThanOrEqual(workingHeader.top + 1);

  const firstShell = page.locator('[data-scroll-anchor="$needs-1"]');
  const moreButton = firstShell.locator('[data-compact-thread-more="true"]');
  await expect(firstShell.locator('[data-compact-thread-resolve="true"]')).toHaveCount(1);
  await expect(firstShell.locator('[data-compact-thread-pin="true"]')).toHaveCount(1);
  await expect(moreButton).toHaveCount(1);

  // Open the real ThreadActionsMenu via ⋯, verify room-scoped menu items render without crashing,
  // and close with Escape returning focus to the trigger button.
  await firstShell.hover();
  await moreButton.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Open thread' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Resolve' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /Pin thread/i })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy thread link' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(moreButton).toBeFocused();
  expect(pageErrors).toEqual([]);

  await scrollToBottom(page);
  const bottomMetrics = await measureList(page);
  expect(bottomMetrics.overlapCount).toBe(0);
  expect(bottomMetrics.scrollTop).toBeGreaterThan(0);
  const quietHeader = bottomMetrics.sections.find((s) => s.id === 'quiet')!.header;
  for (const rect of [...bottomMetrics.workingCards, quietHeader]) {
    expect(rect.top).toBeGreaterThanOrEqual(bottomMetrics.scrollerRect.top - 1);
    expect(rect.bottom).toBeLessThanOrEqual(bottomMetrics.scrollerRect.bottom + 1);
  }
});

test('ungrouped flat mode uses 4px card gap and scrolls with zero overlapping cards', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/space-threads-sections.html?flat=1');
  await expect(page.locator('body')).toHaveAttribute('data-fixture-ready', 'true');
  const list = page.locator('[data-space-threads-list="true"]');
  await expect(list).toHaveAttribute('data-compact-card-count', '32');
  await expect(list).not.toHaveAttribute('data-cards-pending');
  await expect(page.locator('[data-compact-section]')).toHaveCount(0);
  // Retry across a possible one-frame font-load re-probe before checking mounted window bounds.
  await expect.poll(() => page.locator('[data-thread-root-id]').count()).toBeGreaterThan(0);
  await expect.poll(() => page.locator('[data-thread-root-id]').count()).toBeLessThan(32);

  const topMetrics = await measureList(page);
  expect(topMetrics.overlapCount).toBe(0);
  expect(topMetrics.uniqueParentCount).toBe(1);
  expect(topMetrics.adjacentCardGaps.length).toBeGreaterThan(0);
  for (const gap of topMetrics.adjacentCardGaps) {
    expect(gap).toBeCloseTo(4, 1);
  }
  expect(topMetrics.scrollHeight).toBeGreaterThan(topMetrics.clientHeight);

  await scrollToBottom(page);
  await expect(page.locator('[data-thread-root-id="$quiet-20"]')).toBeInViewport();
  const bottomMetrics = await measureList(page);
  expect(bottomMetrics.overlapCount).toBe(0);
  expect(bottomMetrics.scrollTop).toBeGreaterThan(0);
});

test.describe('Compact section touch ownership', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('folds from the in-flow hit box at 50% @webkit', async ({ page }) => {
    await page.goto('/e2e/fixtures/space-threads-sections.html');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-ready', 'true');
    await page.locator('html').evaluate((html) => {
      html.style.fontSize = '50%';
    });
    await expectPageZoom(page, 50);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const header = page.locator('[data-compact-section="needsYou"]');
    const toggle = header.getByRole('button', { expanded: true });
    const { x, y } = await boxedTouchPoint(toggle, 'inset-face');
    await page.touchscreen.tap(x, y);
    await expect(header.getByRole('button', { expanded: false })).toBeVisible();
  });
});
