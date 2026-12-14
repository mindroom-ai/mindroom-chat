import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createThreadFixture, joinRoom, matrixFetch, sendRoomMessage } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

test.use({ video: 'off' });

// Point the app at the disposable homeserver.
const routeConfig = (context: BrowserContext) =>
  context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      json: {
        ...config,
        homeserverList: [HOMESERVER],
        defaultHomeserver: 0,
        allowCustomHomeservers: true,
        hashRouter: { enabled: false },
        auth: { allowRegistration: false, disablePasswordLogin: false },
      },
    });
  });

// Replies differ in what their usage splits: by cache writes, by cache reads only, or not at all.
const aiRun = (
  usd: string,
  split: 'writes' | 'reads' | 'none' = 'writes',
  outputTokensPerSecond?: string
) => ({
  version: 1,
  status: 'completed',
  run_id: '6f1c2b0e-93d4-4c3a-8e57-2d9a1f4b7c60',
  session_id: '!kWzQpLmNoRsTuVwXyZaB:localhost:$Rk3fJ9sQx2LmVb7NcT0pYwZa4Ue8Hd1Gi6Oj5Ks',
  model: { config: 'luna', display_name: 'Luna', id: 'gpt-6-luna', provider: 'openai' },
  usage: {
    input_tokens: 1674,
    output_tokens: 31,
    total_tokens: 1705,
    ...(split === 'none' ? {} : { cache_read_tokens: 1408, uncached_input_tokens: 266 }),
    ...(split === 'writes' ? { cache_write_tokens: 250 } : {}),
    time_to_first_token: '0.412',
    ...(outputTokensPerSecond ? { output_tokens_per_second: outputTokensPerSecond } : {}),
  },
  context: {
    input_tokens: 51663,
    window_tokens: 258000,
    cache_read_input_tokens: 49886,
    uncached_input_tokens: 1777,
  },
  tools: { count: 2 },
  cost: { usd },
});

const registerCostUsers = async (scenario: string) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const username = `cost_${scenario}_${suffix}`;
  const register = (name: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username: name, password, auth: { type: 'm.login.dummy' } }),
    });
  const viewer = await register(username);
  const agent = await register(`mindroom_code_${suffix}`);
  return { viewer, agent, username, password };
};

test('reply stats show what a reply and the conversation so far cost', async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  // Several window sizes and color schemes.
  test.slow();
  const { viewer, agent, username, password } = await registerCostUsers('viewer');
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(agent.user_id)}/displayname`, {
    method: 'PUT',
    accessToken: agent.access_token,
    body: JSON.stringify({ displayname: 'Code' }),
  });
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Cost check',
    topic: 'Reply costs',
    rootBody: 'Plan the release',
    replyBody: 'Keep it short',
    invite: [agent.user_id],
  });
  await joinRoom(HOMESERVER, agent.access_token, fixture.roomId);
  const inThread = {
    rel_type: 'm.thread',
    event_id: fixture.rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: fixture.rootId },
  };
  await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Cut the branch first.',
    'io.mindroom.ai_run': aiRun('0.0034', 'reads'),
    'm.relates_to': inThread,
  });
  await sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'And then?',
    'm.relates_to': inThread,
  });
  // A streamed reply starts without metadata; its final edit carries the cost.
  const streamed = await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Thinking...',
    'io.mindroom.stream_status': 'streaming',
    'm.relates_to': inThread,
  });
  const streamedRun = aiRun('0.0051', 'writes', '68.4');
  await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: '* Then tag it.',
    'm.new_content': {
      msgtype: 'm.text',
      body: 'Then tag it.',
      'io.mindroom.stream_status': 'completed',
      'io.mindroom.ai_run': {
        ...streamedRun,
        cost: { ...streamedRun.cost, subagents_usd: '0.0001', workflows_usd: '0.0012' },
      },
    },
    'm.relates_to': { rel_type: 'm.replace', event_id: streamed },
  });
  await sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Ship it?',
    'm.relates_to': inThread,
  });
  await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Done, v2.4 is tagged.',
    'io.mindroom.ai_run': { ...aiRun('0.0026', 'none'), cost_unknown: true },
    'm.relates_to': inThread,
  });
  // Anyone can write the same keys; only MindRoom's own accounts count.
  await sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Sounds good',
    'io.mindroom.ai_run': aiRun('100'),
    'm.relates_to': inThread,
  });

  await routeConfig(context);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await page.goto(
    `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(fixture.rootId)}`
  );
  await expect(page.getByText('Then tag it.', { exact: true })).toBeVisible();
  await expect(page.getByText(/^Catching up/)).toHaveCount(0);

  // Costs stay in the reply stats; the timeline and thread banner show none.
  await expect(page.getByText(/^\$\d/)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('desktop-light.png') });

  const rowOf = (body: string) => page.locator('[data-message-id]').filter({ hasText: body });
  const detailsOf = (body: string) =>
    rowOf(body).getByRole('button', { name: 'Reply stats', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Reply stats' });
  const replyStats = dialog.getByRole('region', { name: 'This reply', exact: true });
  const conversation = dialog.getByRole('region', { name: 'Conversation', exact: true });
  const section = (heading: string) =>
    dialog
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: heading, exact: true }) });

  await rowOf('Then tag it.').hover();
  await detailsOf('Then tag it.').click();
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await expect(replyStats).toContainText('Cost$0.0064');
  await expect(replyStats).toContainText('Direct$0.0051');
  await expect(replyStats).toContainText('Sub-agents$0.0001');
  await expect(replyStats).toContainText('Workflows$0.0012');
  await expect(conversation).toContainText('Through this reply');
  await expect(conversation).toContainText('Cost$0.0098');
  await expect(conversation).toContainText('2 replies');
  await expect(
    conversation.getByRole('heading', { name: 'Cost by reply', exact: true })
  ).toBeVisible();
  const history = conversation.getByRole('list', {
    name: 'Cost of each reply in this conversation',
  });
  await expect(history.getByRole('listitem')).toHaveCount(3);
  await expect(history.getByRole('listitem').nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(history.getByRole('listitem').nth(1)).toHaveText('Reply 2: $0.0064');
  await expect(history.getByRole('listitem').last()).toHaveText('Reply 3: ≥ $0.0026');
  await expect(conversation).toContainText('This reply · 2 of 3');
  // A short thread's bars run from edge to edge of the chart and stay narrow.
  const layout = await history.evaluate((list) => {
    const box = list.getBoundingClientRect();
    const bars = [...list.children].map((bar) => bar.getBoundingClientRect());
    return {
      start: bars[0]!.left - box.left,
      end: box.right - bars[bars.length - 1]!.right,
      widest: Math.max(...bars.map((bar) => bar.width)),
    };
  });
  expect(layout.start).toBeLessThan(1);
  expect(layout.end).toBeLessThan(1);
  expect(layout.widest).toBeLessThanOrEqual(32);
  // Pointing at a bar names its reply in the caption; pointing at a token part gives its share.
  // Each bar's hidden label already reads "Reply N: $…", so check the ring and the caption.
  await history.getByRole('listitem').first().hover();
  await expect(history.getByRole('listitem').first()).toHaveAttribute('data-pointed', 'true');
  await expect(conversation).not.toContainText('This reply · 2 of 3');
  await replyStats.locator('[aria-hidden] > span').first().hover();
  await expect(page.getByText('1,408 · 82.6%', { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(conversation).toContainText('This reply · 2 of 3');
  await expect(replyStats).toContainText('Tokens1,705');
  await expect(replyStats).toContainText('From cache 1,408');
  await expect(replyStats).toContainText('Written to cache 250');
  await expect(replyStats).toContainText('Not cached 16');
  const contextWindow = section('Context window');
  const contextSummary = contextWindow.locator('summary');
  await expect(contextSummary).toHaveText('51,663 of 258,000 · 20.0%');
  await contextSummary.focus();
  await page.keyboard.press('Enter');
  await expect(contextWindow.locator('li').first()).toBeVisible();
  await expect(contextWindow.locator('li')).toHaveText([
    'From cache 49,886 19.3%',
    'Uncached input 1,777 0.7%',
  ]);
  await page.keyboard.press('Enter');
  await expect(contextWindow.locator('li').first()).not.toBeVisible();
  await expect(dialog).toContainText('2 tool calls');
  await expect(dialog).toContainText('First token 412 ms');
  await expect(dialog.getByText('Speed 68 tok/s', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('desktop-dialog-light.png') });
  // High-contrast modes replace backgrounds, so the chart keeps its own colors there.
  await page.emulateMedia({ forcedColors: 'active' });
  const barColors = await history
    .getByRole('listitem')
    .evaluateAll((bars) => bars.map((bar) => getComputedStyle(bar).backgroundColor));
  expect(new Set(barColors).size).toBe(3);
  await page.emulateMedia({ forcedColors: 'none' });
  await dialog.getByText('Technical details', { exact: true }).click();
  await expect(
    dialog.getByText('6f1c2b0e-93d4-4c3a-8e57-2d9a1f4b7c60', { exact: true })
  ).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('desktop-dialog-dark.png') });
  await page.keyboard.press('Escape');
  // The disclosure shows the parts of the conversation total without replacing reply usage.
  await rowOf('Done, v2.4 is tagged.').hover();
  await detailsOf('Done, v2.4 is tagged.').click();
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await expect(replyStats).toContainText('Cost≥ $0.0026');
  await expect(conversation).toContainText('some spend unknown');
  const breakdown = conversation.locator('details');
  const summary = breakdown.locator('summary');
  await expect(breakdown.locator('li').first()).not.toBeVisible();
  await summary.focus();
  await page.keyboard.press('Space');
  await expect(breakdown.locator('li').first()).toBeVisible();
  await expect(breakdown.locator('li')).toHaveText([
    'From cache 2,816 55.1%',
    'Written to cache 250 4.9%',
    'Not cached 16 0.3%',
    'Uncached input 266 5.2%',
    'Input 1,674 32.7%',
    'Output 93 1.8%',
  ]);
  await expect(conversation).toContainText('Tokens5.1K3 replies');
  await expect(replyStats.locator('li')).toHaveText(['Input 1,674 98.2%', 'Output 31 1.8%']);
  await page.screenshot({ path: testInfo.outputPath('conversation-desktop-dialog-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: testInfo.outputPath('conversation-desktop-dialog-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // The viewer's own message wrote the keys too, but they count only from MindRoom's own
  // accounts: it gets no model chip and no reply stats, in its header or in its menu.
  const ownRow = page.locator('[data-message-id]').filter({ hasText: 'Sounds good' });
  await expect(ownRow).toBeVisible();
  await expect(ownRow.getByRole('button', { name: /^Model: / })).toHaveCount(0);
  await expect(detailsOf('Sounds good')).toHaveCount(0);
  await ownRow.hover();
  await expect(detailsOf('Sounds good')).toHaveCount(0);
  await ownRow.getByRole('button', { name: 'More Options', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Reply stats', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  // A phone has no hover, so focusing the row reveals the toolbar and opens details from keyboard.
  await rowOf('Cut the branch first.').focus();
  await detailsOf('Cut the branch first.').focus();
  await page.keyboard.press('Enter');
  await expect(conversation).toContainText('Cost$0.0034');
  await expect(conversation).toContainText('This reply · 1 of 3');
  await expect(dialog.getByText(/^Speed /)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('phone-dialog-dark.png') });
  // The disclosure is closed on a fresh open, without hiding this reply's tokens.
  await expect(breakdown.locator('li').first()).not.toBeVisible();
  await expect(replyStats).toContainText('Tokens1,705');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: testInfo.outputPath('phone-dialog-light.png') });

  // Long currency formats such as "0,0051 US$" must stay inside the card on a phone.
  const es = JSON.parse(
    readFileSync(new URL('../../src/app/i18n/locales/es.json', import.meta.url), 'utf8')
  ) as { mindroomUi: { messages: Record<string, Record<string, string>> } };
  const esReplyStatsLabel = es.mindroomUi.messages.mindroomMessageControls!.replyDetails;
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 360, height: 780 });
  await page.evaluate(() => localStorage.setItem('i18nextLng', 'es'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  const esRow = page.locator('[data-message-id]').filter({ hasText: 'Then tag it.' });
  // The keyboard entry point is covered above. Use the stable time trigger after reload.
  await esRow.locator('time').click();
  const esDialog = page.getByRole('dialog', { name: esReplyStatsLabel });
  const esReplyStats = esDialog.getByRole('region', {
    name: es.mindroomUi.messages.mindroomReplyDetails!.thisReply,
    exact: true,
  });
  await expect(esReplyStats).toContainText('Coste directo');
  await expect(esReplyStats).toContainText('Flujos de trabajo');
  await expect(esReplyStats).toContainText('US$');
  const esConversation = esDialog.getByRole('region', { name: 'Conversación', exact: true });
  await expect(esConversation).toContainText('US$');
  // Check the rendered figures in both scopes, without geometry from collapsed disclosures.
  const outside = await esReplyStats.or(esConversation).evaluateAll((regions) =>
    regions.flatMap((region) =>
      [region, ...region.querySelectorAll('*')].flatMap((element) => {
        if (!element.parentElement || element.closest('details:not([open]) > :not(summary)'))
          return [];
        const rect = element.getBoundingClientRect();
        const box = element.parentElement.getBoundingClientRect();
        return rect.width > 0 && (rect.right > box.right + 1 || rect.left < box.left - 1)
          ? [`${element.tagName} ${element.textContent?.slice(0, 24)}`]
          : [];
      })
    )
  );
  expect(outside).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('phone-dialog-es.png') });

  const esHistory = esConversation.getByRole('list', {
    name: es.mindroomUi.messages.mindroomReplyDetails!.costHistory,
  });
  const esCaption = esHistory.locator('..').locator('ol + div');
  await esHistory.locator('..').scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await esHistory.boundingBox())!;
  const lowerBound = esCaption.getByText('Respuesta 3: ≥ 0,0026 US$', { exact: true });
  // The longer price must stay pointed even near an edge of the original hit area.
  await page.mouse.move(x + width - 8, y + 4);
  await expect(lowerBound).toBeVisible();
  await page.mouse.move(x + width - 8, y + height - 4);
  await expect(lowerBound).toBeInViewport();
  expect((await esHistory.boundingBox())?.y).toBeCloseTo(y, 0);
  await page.mouse.move(x + 8, y + 4);
  await expect(esCaption.getByText('Respuesta 1: 0,0034 US$', { exact: true })).toBeVisible();

  // Hover the center of the short bar when the dialog is tall enough not to scroll.
  await page.mouse.move(0, 0);
  await page.setViewportSize({ width: 360, height: 930 });
  await esHistory.locator('..').scrollIntoViewIfNeeded();
  const scrolling = await esHistory.evaluate((list) => {
    const viewport = list.closest('[data-y-scrollbar-width]')!;
    return viewport.scrollHeight > viewport.clientHeight;
  });
  expect(scrolling).toBe(false);
  const chartTop = (await esHistory.boundingBox())!.y;
  await esHistory.getByRole('listitem').last().hover();
  const hoveredTop = await esHistory.evaluate(async (list) => {
    // Give the browser a paint and a chance to send pointerleave after any reflow.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    return list.getBoundingClientRect().top;
  });
  expect(hoveredTop).toBeCloseTo(chartTop, 0);
  await expect(lowerBound).toBeInViewport();
});

test('streamed reply costs load directly and reopen without more relations requests', async ({
  page,
  context,
}) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  const { viewer, agent, username, password } = await registerCostUsers('history');
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Cost history',
    topic: 'Reply costs across pages',
    rootBody: 'Plan the release',
    replyBody: 'Keep it short',
    invite: [agent.user_id],
  });
  await joinRoom(HOMESERVER, agent.access_token, fixture.roomId);
  const send = async (body: string) => {
    const sendMessage = (content: Parameters<typeof sendRoomMessage>[3]) =>
      sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, content);
    const id = await sendMessage({
      msgtype: 'm.text',
      body: 'Sketching…',
      'm.relates_to': { rel_type: 'm.thread', event_id: fixture.rootId },
    });
    for (const [index, draft] of ['Penciling…', 'Inking…', body].entries()) {
      const complete = index === 2;
      // eslint-disable-next-line no-await-in-loop
      await sendMessage({
        msgtype: 'm.text',
        body: `* ${draft}`,
        'm.relates_to': { rel_type: 'm.replace', event_id: id },
        'm.new_content': {
          msgtype: 'm.text',
          body: draft,
          'io.mindroom.stream_status': complete ? 'completed' : 'streaming',
          ...(complete ? { 'io.mindroom.ai_run': aiRun('0.01') } : {}),
        },
      });
    }
    return id;
  };
  const first = await send('First sketch');
  await Promise.all(Array.from({ length: 63 }, (_, index) => send(`Sketch ${index + 2}`)));
  const target = await send('Final sketch');
  await routeConfig(context);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await page.goto(
    `/home/${encodeURIComponent(fixture.roomId)}/${encodeURIComponent(target)}?threadId=${encodeURIComponent(fixture.rootId)}`
  );
  const row = page.locator(`[data-message-id="${target}"]`);
  await expect(row).toBeVisible();
  const older = page.locator(`[data-message-id="${first}"]`);
  await expect(older).toHaveCount(0);
  await expect(page.getByText('Load Older Messages', { exact: true })).toBeVisible();
  const relations: URL[] = [];
  let latestRelation = Date.now();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes(`/rooms/${encodeURIComponent(fixture.roomId)}/relations/`)) {
      relations.push(url);
      latestRelation = Date.now();
    }
  });
  // Let the timeline's SDK edit probes settle before counting the dialog's own fetches.
  await expect.poll(() => Date.now() - latestRelation).toBeGreaterThan(400);
  relations.length = 0;
  const open = async () => {
    await row.hover();
    await row.getByRole('button', { name: 'Reply stats', exact: true }).click();
  };
  await open();
  const dialog = page.getByRole('dialog', { name: 'Reply stats' });
  const cost = dialog.getByRole('region', { name: 'Conversation', exact: true });
  await expect(cost).toContainText('Cost$0.65');
  await expect(cost).toContainText('65 replies');
  await expect(cost).not.toContainText('≥');
  const bars = cost
    .getByRole('list', { name: 'Cost of each reply in this conversation' })
    .getByRole('listitem');
  await expect(bars).toHaveCount(40);
  await expect(bars.last()).toHaveText('Reply 65: $0.01');
  await expect(cost.getByText('26–65', { exact: true })).toBeVisible();
  await expect(older).toHaveCount(0);
  expect(relations).toHaveLength(1);
  expect(relations[0]?.pathname).toMatch(/\/m\.thread$/);
  expect(relations[0]?.searchParams.get('recurse')).not.toBe('true');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await open();
  expect(await cost.textContent()).toContain('Cost$0.65');
  expect(relations).toHaveLength(1);
});
