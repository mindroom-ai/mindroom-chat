import { expect, test } from '@playwright/test';
import { bounds, expectNoCompetingHits, measureHitAreas } from '../helpers/hitAreas';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: 'en-US' });

test('call notice dismissals stay flat with separate full touch targets @webkit', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/call-panel-names.html?notices');
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  for (const [copy, action] of [
    ['Allow Screen Recording', 'Open System Settings'],
    ['Your microphone stopped', 'Turn back on'],
    ['Screen sharing stopped when you left the app.', 'Share again'],
    ['Could not share your entire screen.', undefined],
    ['Voice call error: No audio device', undefined],
  ] as const) {
    const critical = copy.startsWith('Voice call error');
    const notice = page.getByRole(critical ? 'alert' : 'status').filter({ hasText: copy });
    await notice.scrollIntoViewIfNeeded();
    const dismiss = notice.getByRole('button', {
      name: critical ? 'Dismiss voice call error' : 'Dismiss notice',
      exact: true,
    });
    const face = dismiss.locator(':scope > span');
    await expect(face).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(face).toHaveCSS('box-shadow', 'none');
    const targets = action ? dismiss.or(notice.getByRole('button', { name: action })) : dismiss;
    expect(await measureHitAreas(page, targets)).toEqual({ checked: action ? 2 : 1, misses: [] });
    await expectNoCompetingHits(targets);
    for (const target of await targets.all()) {
      const { width, height } = await bounds(target);
      expect(Math.min(width, height), `${copy} ${target}`).toBeGreaterThanOrEqual(44);
    }
  }
});
