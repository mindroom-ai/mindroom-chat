import { expect, test, type Locator } from '@playwright/test';
import { routeFaviconPreviews } from '../helpers/faviconRoutes';

test.use({ serviceWorkers: 'block' });

async function expectIconToScaleWithLink(link: Locator) {
  const icon = link.locator('img');
  await expect(icon).toHaveAttribute('src', /^blob:/);
  // This fixture serves a real 16x16 ICO, not an image with an ICO filename.
  await expect.poll(() => icon.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(16);
  const fontSize = await link.evaluate((anchor) => parseFloat(getComputedStyle(anchor).fontSize));
  await expect(icon).toHaveCSS('width', `${fontSize}px`);
  await expect(icon).toHaveCSS('height', `${fontSize}px`);
  await expect(icon.locator('..')).toHaveCSS('padding-inline-start', `${fontSize * 1.25}px`);
  return fontSize;
}

test('inline icons preserve text, resize with messages, and recover after edits', async ({
  page,
  context,
  baseURL,
}) => {
  const homeserver = new URL(baseURL!).origin;
  const { previews, downloads } = await routeFaviconPreviews(context, homeserver, 'ico');
  const external: string[] = [];
  await context.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin === homeserver) await route.fallback();
    else {
      external.push(route.request().url());
      await route.abort();
    }
  });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['', '?dark']) {
    await page.goto(`/e2e/fixtures/link-favicons.html${theme}`);
    const room = page.getByRole('region', { name: 'Room messages' });
    const thread = page.getByRole('region', { name: 'Thread messages' });
    const plainLink = room.getByRole('link', { name: 'https://github.com/example/chat/' });
    const roomSize = await expectIconToScaleWithLink(plainLink);
    const threadLink = thread.getByRole('link', {
      name: 'https://github.com/example/thread',
      exact: true,
    });
    const threadSize = await expectIconToScaleWithLink(threadLink);
    expect(threadSize).toBeLessThan(roomSize);
    await expect(threadLink.locator('img')).toHaveCSS('right', '0px');
    await expect
      .poll(() =>
        room.evaluate((section) => {
          const link = section.querySelector('a[href="https://github.com/example/chat/"]');
          const icon = link?.querySelector('img');
          const labelNode = link?.lastChild;
          if (!icon || !labelNode) return false;
          const label = document.createRange();
          label.selectNodeContents(labelNode);
          // Exercise widths that would leave room for the icon on one line but not its label.
          const style = (section as HTMLElement).style;
          const previous = style.inlineSize;
          try {
            for (let width = 220; width <= 360; width += 5) {
              style.inlineSize = `${width}px`;
              const firstLine = label.getClientRects()[0];
              const { top, height } = icon.getBoundingClientRect();
              const center = top + height / 2;
              if (!firstLine || center < firstLine.top || center > firstLine.bottom) return false;
            }
            return true;
          } finally {
            style.inlineSize = previous;
          }
        })
      )
      .toBe(true);
    await expect(plainLink).toHaveAttribute('target', '_blank');
    await expect(room.getByRole('link', { name: 'the docs' }).locator('strong')).toHaveText(
      'the docs'
    );
    for (const spoiler of await room.locator('[data-mx-spoiler]').all()) {
      await expect(spoiler.locator('img')).toHaveCount(0);
      // Keyboard disclosure also handles a spoiler nested inside a navigable link.
      await spoiler.press('Space');
      await expect(spoiler).toHaveAttribute('aria-pressed', 'false');
      await expect(spoiler.locator('img')).toHaveCount(0);
    }
    await expect(room.getByRole('link', { name: 'Nested secret' }).locator('img')).toHaveCount(0);
    await expect.poll(() => previews).toContain('https://broken-site.com/favicon.ico');
    await expect(room.getByRole('link', { name: 'Updated link' }).locator('img')).toHaveCount(0);
    expect(await room.innerText()).toContain('https://example.com/code');
    expect(await page.getByRole('img').count()).toBe(0);
    await page.getByRole('button', { name: 'Edit link' }).click();
    await expect(room.getByRole('link', { name: 'Updated link' }).locator('img')).toHaveCount(1);
    await page.getByRole('button', { name: 'Toggle previews' }).click();
    await expect(page.locator('img')).toHaveCount(0);
    await expect(plainLink).toHaveText('https://github.com/example/chat/');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true);
  }
  expect(previews.toSorted()).toEqual([
    'https://broken-site.com/favicon.ico',
    'https://broken-site.com/favicon.ico',
    'https://github.com/favicon.ico',
    'https://github.com/favicon.ico',
  ]);
  expect(downloads).toHaveLength(2);
  expect(external).toEqual([]);
});
