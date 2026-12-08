import { expect, test, type Page } from '@playwright/test';

test.use({ video: 'off' });

const expectNoOverflow = async (page: Page) => {
  const overflowing = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        'main, [data-workflow-run-card], [data-workflow-run-shelf], details[open] ul'
      ),
    ]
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
      const stop = live.getByRole('button', { name: 'Stop' });
      await stop.focus();
      await expect(stop).toBeFocused();

      const receipt = page.getByRole('region', { name: 'Review API contract changes' });
      const toggle = receipt.getByRole('button', { name: /Review API contract changes/ });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toContainText('24 steps done · 2 failed');
      await expect(receipt.getByText(/Compare the sample API contract/)).toBeHidden();
      await expectNoOverflow(page);
      await receipt.getByRole('button', { name: 'Graph' }).click();
      const panel = page.getByTestId('workflow-panel');
      await expect(panel).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await panel.getByRole('button', { name: 'Close', exact: true }).click();

      await toggle.click();
      await expect(receipt.getByText(/Compare the sample API contract/)).toBeVisible();
      await expect(receipt.getByRole('button', { name: 'Graph' })).toHaveCount(1);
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
      await expect(interruptedToggle).toContainText('Stopped at the cost limit');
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
