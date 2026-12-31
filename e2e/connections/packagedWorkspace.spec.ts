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

for (const width of [2000, 1100]) {
  test(`keeps Agent Keys service text readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/e2e/fixtures/connections-workspace.html?keys');
    const workspace = page.locator('.mr-connections-root');
    const sections = workspace.getByRole('navigation', { name: 'Connections sections' });
    await sections.getByRole('button', { name: 'Agent Keys', exact: true }).click();
    const pane = workspace.getByRole('region', { name: 'Connections', exact: true });
    await pane.getByRole('button', { name: 'Expand Archive agent' }).click();

    const service = 'Coastal monitoring station';
    const row = pane.getByLabel(service, { exact: true });
    const title = row.getByText(service, { exact: true });
    await expect(title).toBeVisible();
    expect(
      await title.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return { lines: range.getClientRects().length, overflow: el.scrollWidth - el.clientWidth };
      })
    ).toEqual({ lines: 1, overflow: 0 });
    await expect(row.locator('th')).toHaveCSS('display', width === 2000 ? 'table-cell' : 'block');
    if (width === 2000) {
      const description = row.getByText('Read tide and wave forecasts.', { exact: true });
      await expect(description).toBeVisible();
      expect(await description.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    expect(await pane.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  });
}

test('turns encrypted rooms on from the packaged agent row', async ({ page }) => {
  await page.goto('/e2e/fixtures/connections-workspace.html?rooms=off');
  await page.getByRole('button', { name: 'Expand Mind' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Let Mind use your encrypted rooms?' });
  await expect(dialog.getByText(/Other people see its messages as yours/)).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: 'Also read older messages' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Turn on' }).click();
  await expect(
    page.getByText(
      'Mind can read your encrypted rooms and send there as you. Its device is verified.'
    )
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add older messages' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Older messages added.' })).toBeVisible();
});

test('shows pending Matrix sign-in in narrow dark RTL without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto('/e2e/fixtures/connections-workspace.html?matrix=pending&dark&rtl');
  const account = page.getByRole('group', { name: 'Connect my Matrix account' });
  await expect(account).toBeVisible();
  await expect(account).toHaveCSS('direction', 'rtl');
  await expect(account).toHaveCSS('color-scheme', 'dark');
  await expect(account.getByText('PINE-MOTH', { exact: true })).toHaveCSS('direction', 'ltr');
  await expect(account.getByRole('link', { name: 'Open Matrix sign-in' })).toHaveAttribute(
    'href',
    'https://signin.willow.example/activate?code=PINE-MOTH'
  );
  expect(await account.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true
  );
  await account.getByRole('button', { name: 'Cancel' }).click();
  await expect(account.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
});

test('uses the Matrix account heading for connected and expired sign-ins', async ({ page }) => {
  const account = page.getByRole('group', { name: 'Matrix account', exact: true });
  await page.goto('/e2e/fixtures/connections-workspace.html?matrix=connected');
  await expect(account.getByText('@river:willow.example', { exact: true })).toBeVisible();
  await expect(account.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();

  await page.goto('/e2e/fixtures/connections-workspace.html?matrix=reconnect');
  await expect(account.getByText('Your Matrix sign-in expired.')).toBeVisible();
  await expect(account.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();
});
