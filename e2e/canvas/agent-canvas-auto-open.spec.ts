import {
  expect,
  openLobby,
  routeClientConfig,
  sendFromComposer,
  showThread,
  startThread,
  test,
  threadUrl,
  uniqueWord,
  waitForAgentReply,
  waitForThreadEvent,
  type MatrixEvent,
} from '../helpers/agentStack';
import { alignUiActionSync } from '../helpers/uiActionSync';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

// A live canvas request opens the Canvas panel by itself when the deployment lets the agent's
// homeserver do so (`mindroom.uiActions.autoOpenFromHomeservers`). Each test runs in a new browser
// context restored from the signed-in storage state, so its first page load is a browser session's
// first: no service worker yet, which takes the page with one reload.
test.describe.configure({ timeout: 300_000 });
test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

const isCanvasRequest = (event: MatrixEvent): boolean =>
  (event.content['io.mindroom.ui_action'] as { action?: unknown } | undefined)?.action ===
  'show_canvas';

test('a live canvas request opens by itself on the first load of a browser session @webkit', async ({
  context,
  page,
  stack,
}) => {
  const agentServer = stack.agents.helper.slice(stack.agents.helper.indexOf(':') + 1);
  await routeClientConfig(page, stack, { uiActions: { autoOpenFromHomeservers: [agentServer] } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await alignUiActionSync(context, page, stack.homeserver);

  await openLobby(page, stack);
  const rootId = await startThread(stack, `${uniqueWord('autoopen')} hello`);
  await showThread(page, stack, rootId);
  await waitForAgentReply(stack, rootId, (body) => body.includes('You said'), {
    timeout: 120_000,
  });

  // A person reading the thread asks for the canvas; the request only opens a focused window.
  await page.bringToFront();
  await sendFromComposer(page, '#canvas please');
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  await waitForThreadEvent(stack, rootId, isCanvasRequest, {
    timeout: 120_000,
    description: 'the canvas request',
  });

  const panel = page.getByRole('complementary', { name: 'Canvas panel' });
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel).toContainText('Interactive panel from Helper');
  await page.screenshot({ path: test.info().outputPath('first-load-auto-opened.png') });
});

// Chat starts from the configuration it cached on an earlier load and fetches config.json while it
// runs; an operator who turns canvases off gets that on the load that fetches the change.
test.describe(() => {
  // The change reaches the page through a route.
  test.use(blockWebKitServiceWorkers);

  test('canvases turned off in a refreshed configuration are off on that load @webkit', async ({
    page,
    stack,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openLobby(page, stack);
    const rootId = await startThread(stack, `${uniqueWord('switch')} #canvas`);
    await waitForThreadEvent(stack, rootId, isCanvasRequest, {
      timeout: 120_000,
      description: 'the canvas request',
    });

    // The cache now holds canvases on; config.json says off from here.
    await routeClientConfig(page, stack, { canvas: { enabled: false } });
    const refreshed = page.waitForResponse((response) => response.url().endsWith('/config.json'));
    await page.goto(threadUrl(stack, rootId), { timeout: 180_000 });
    await refreshed;

    // The notice says canvases are off and offers a text version instead of a dead Open canvas.
    const ask = page.getByRole('button', { name: 'Ask for a text version', exact: true }).first();
    await expect(ask).toBeVisible({ timeout: 90_000 });
    await expect(
      page.getByText('Canvas shared · panels are off in this app').first()
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open canvas', exact: true })).toHaveCount(0);
    await expect(page.getByRole('complementary', { name: 'Canvas panel' })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('canvases-off-applied.png') });
  });
});
