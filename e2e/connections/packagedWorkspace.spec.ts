import { expect, test } from '@playwright/test';

for (const dark of [false, true]) {
  test(`embeds the packaged workspace in ${dark ? 'narrow dark' : 'desktop light'} Chat`, async ({
    page,
  }) => {
    await page.setViewportSize(dark ? { width: 375, height: 700 } : { width: 1280, height: 850 });
    await page.goto(`/e2e/fixtures/connections-workspace.html${dark ? '?dark' : ''}`);
    const workspace = page.locator('.mr-connections-root');
    const directory = workspace.getByRole('region', { name: 'Connections', exact: true });
    await expect(workspace).toHaveCSS('color-scheme', dark ? 'dark' : 'light');
    await expect(directory).toBeVisible();
    const [paneBottom, workspaceBottom] = await directory.evaluate((pane) => [
      pane.getBoundingClientRect().bottom,
      pane.closest('.mr-connections-root')?.getBoundingClientRect().bottom,
    ]);
    expect(paneBottom).toBe(workspaceBottom);
    await expect(workspace.getByRole('main')).toHaveCount(0);
    await expect(page.getByText('Outside the workspace')).toBeVisible();
    await expect(page.getByText('Outside the workspace')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    await expect(page.getByText('Outside the workspace')).toHaveCSS('margin-top', '9px');

    const agentsHeading = directory.getByRole('heading', { name: 'Agents & tools', level: 1 });
    await expect(agentsHeading).toBeVisible();
    const search = directory.getByRole('searchbox', { name: 'Search agents, tools, or services' });
    const grouping = directory.getByRole('radiogroup', { name: 'Group connections by' });
    const byService = grouping.getByRole('radio', { name: 'By service' });
    const notes = directory.getByRole('button', { name: 'Expand Example Notes' });
    const calendar = directory.getByRole('button', { name: 'Expand Example Calendar' });
    await expect(search).toBeVisible();
    await expect(grouping.getByRole('radio', { name: 'By agent' })).toBeChecked();
    await expect(directory.getByRole('button', { name: 'Expand Archive agent' })).toBeVisible();
    await byService.click();
    await expect(calendar).toBeVisible();
    await search.fill('Find notes');
    await expect(notes).toBeVisible();
    await expect(calendar).toHaveCount(0);

    await page.reload();
    await expect(byService).toBeChecked();
    await expect(search).toHaveValue('');
    await expect(notes).toBeVisible();
    await expect(calendar).toBeVisible();

    if (dark) {
      const picker = workspace.getByRole('button', { name: 'Connections sections', exact: true });
      await expect(picker).toHaveText('Connections');
      await expect(picker).toHaveAccessibleDescription('Agents & tools');
      await expect(agentsHeading).toBeVisible();
      await picker.click();
      const menu = page.getByRole('menu', { name: 'Connections sections' });
      await expect(menu.getByRole('menuitemradio', { name: 'Agents & tools' })).toBeChecked();
      await menu.getByRole('menuitemradio', { name: 'External apps' }).click();
      await expect(picker).toHaveText('Connections');
      await expect(picker).toHaveAccessibleDescription('External apps');
    } else {
      const sections = workspace.getByRole('navigation', { name: 'Connections sections' });
      await sections.getByRole('button', { name: 'External apps' }).click();
    }
    const sectionHeading = directory.getByRole('heading', { level: 1 });
    await expect(sectionHeading).toHaveText('External apps');
    await expect(sectionHeading).toBeVisible();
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
