import { expect, test } from '@playwright/test';

for (const dark of [false, true]) {
  test(`embeds the packaged workspace in ${dark ? 'narrow dark' : 'desktop light'} Chat`, async ({
    page,
  }) => {
    await page.setViewportSize(dark ? { width: 375, height: 700 } : { width: 1280, height: 850 });
    await page.goto(`/e2e/fixtures/connections-workspace.html${dark ? '?dark' : ''}`);
    const workspace = page.locator('.mr-connections-root');
    await expect(workspace.getByRole('heading', { name: 'Connections' })).toBeVisible();
    await expect(workspace).toHaveCSS('color-scheme', dark ? 'dark' : 'light');
    await expect(workspace.getByRole('region', { name: 'Connections', exact: true })).toBeVisible();
    await expect(workspace.getByRole('main')).toHaveCount(0);
    await expect(page.getByText('Outside the workspace')).toBeVisible();
    await expect(page.getByText('Outside the workspace')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    await expect(page.getByText('Outside the workspace')).toHaveCSS('margin-top', '9px');

    await workspace.getByRole('button', { name: /External apps/ }).click();
    await expect(workspace.getByRole('heading', { name: 'MindRoom MCP gateway' })).toBeVisible();
    const opener = workspace.getByRole('button', { name: 'Disconnect all' });
    await opener.click();
    const dialog = workspace.getByRole('dialog', { name: 'Disconnect all clients?' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCSS('position', 'fixed');
    await expect(dialog).toHaveCSS('border-top-width', '1px');
    await expect(dialog).toHaveCSS('color-scheme', dark ? 'dark' : 'light');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
}
