import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HOMESERVER } from '../helpers/disposableAccounts';
import {
  allowActiveRunsState,
  matrixFetch,
  publishActiveRuns,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { closePanel, openPanelRoom, panelLocator, type PanelRoom } from '../helpers/sidePanels';
import { deferred } from '../helpers/threadHistory';

const FIRST = 'Choose a region';
const SECOND = 'Choose a date';
const WORK = 'Read the available options before answering.';
const REPLY_ID = 'e2e-interleaved-primary';
const LINK_FORMAT = 'org.matrix.custom.html';

const find = (page: Page) => page.getByRole('search', { name: 'Find in conversation' });
const expectFindLabel = async (
  page: Page,
  eventId: string,
  label: string,
  target: 'link' | 'label' | 'title'
) => {
  await find(page).getByRole('searchbox').fill(label);
  await expect(find(page).getByText('1 of 1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        ({ eventId, label, target }) =>
          [...(CSS.highlights.get('mindroom-find-active') ?? [])].some((range) => {
            if (!(range instanceof Range)) return false;
            const text = range.startContainer.parentElement;
            const { width, height } = range.getBoundingClientRect();
            return (
              range.toString() === label &&
              width > 0 &&
              height > 0 &&
              text?.closest('[data-message-id]')?.getAttribute('data-message-id') === eventId &&
              !!text?.closest(
                target === 'title'
                  ? '[data-canvas-notice-title]'
                  : target === 'label'
                    ? '[data-find-active-only]'
                    : 'a'
              )
            );
          }),
        { eventId, label, target }
      )
    )
    .toBe(true);
};

test.use({ viewport: { width: 1280, height: 1000 }, video: 'off' });
test.describe.configure({ timeout: 180_000 });
test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

const fixture = (page: Page, { agent, viewer, roomId }: PanelRoom, threadId: string | null) => {
  const inScope = threadId ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } } : {};
  const send = (content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, agent.accessToken, roomId, content);
  const replaceReply = (id: string, next: Record<string, unknown> & { body: string }) =>
    send({
      ...next,
      body: `* ${next.body}`,
      'm.new_content': next,
      'm.relates_to': { rel_type: 'm.replace', event_id: id },
    });
  return {
    row: (eventId: string) => page.locator(`[data-message-id="${eventId}"]`),
    beginReply: (msgtype = 'm.text') =>
      send({
        msgtype,
        body: 'Starting a draft',
        'io.mindroom.reply_id': REPLY_ID,
        'io.mindroom.stream_status': 'streaming',
        ...inScope,
      }),
    canvas: (title: string, metadata = {}, replaces?: string) => {
      const notice = {
        msgtype: 'm.notice',
        body: `Interactive panel: ${title}. Open it in MindRoom Chat to respond.`,
        ...inScope,
        'io.mindroom.ui_action': {
          version: 1,
          action: 'show_canvas',
          requester_id: viewer.userId,
          agent_user_id: agent.userId,
          room_id: roomId,
          thread_id: threadId,
          inline: true,
          reply_id: REPLY_ID,
          canvas: { title, html: '<label>Choice <input name="choice"></label>' },
          ...metadata,
        },
      };
      return replaces ? replaceReply(replaces, notice) : send(notice);
    },
    href: (id: string) =>
      `https://matrix.to/#/${encodeURIComponent(roomId)}/${encodeURIComponent(id)}`,
    replaceReply,
  };
};

const openCanvasRoom = async (context: BrowserContext, page: Page, surface: 'thread' | 'room') => {
  const room = await openPanelRoom(context, page);
  const { roomId, rootId, viewer } = room;
  const threadId = surface === 'thread' ? rootId : null;
  if (!threadId) {
    await seedRoomOverviewState({ page, roomId, userId: viewer.userId, viewMode: 'classic' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  }
  return { room, threadId };
};

for (const surface of ['thread', 'room'] as const) {
  test(`keeps the same running Canvas between reply paragraphs in the ${surface}`, async ({
    page,
    context,
  }) => {
    const { room, threadId } = await openCanvasRoom(context, page, surface);
    const { viewer, roomId } = room;
    await allowActiveRunsState(HOMESERVER, viewer.accessToken, roomId);
    await publishActiveRuns(HOMESERVER, room.agent, roomId, [threadId]);
    const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, threadId);
    const replyId = await beginReply(threadId ? 'm.notice' : 'm.text');
    const reply = row(replyId);
    await expect(reply.getByText('Starting a draft')).toBeVisible();

    const firstId = await canvas(FIRST);
    const secondId = await canvas(SECOND);
    await replaceReply(replyId, {
      msgtype: 'm.notice',
      body: 'Preparing the controls',
      'io.mindroom.stream_status': 'streaming',
    });
    await expect(reply.getByText('Preparing the controls')).toBeVisible();
    await expect(row(firstId)).toHaveCount(0);
    await expect(row(secondId)).toHaveCount(0);
    await expect(page.locator('[data-inline-canvas]')).toHaveCount(0);

    const compactions = [
      {
        id: 'after-dates',
        phase: 'mid_turn',
        after_tool: 2,
        status: 'success',
        started_at: Date.now(),
        duration_ms: 200,
        before_tokens: 12_000,
        after_tokens: 3_000,
      },
    ];
    // The second paragraph before the first slot used to reuse a prose key after it on fold.
    const replace = async (tail: string, complete = false, removed = false) => {
      const body = `${WORK}\n\n🔧 \`read_file\` [1]\n\n**Paragraph A**\n\nParagraph A continued\n\n${
        removed ? '' : `[Canvas: ${FIRST}](${href(firstId)})\n\n`
      }Paragraph B\n\n🔧 \`read_dates\` [2]\n\n[Canvas: ${SECOND}](${href(secondId)})\n\nParagraph C ${tail}`;
      const next = {
        msgtype: complete ? 'm.text' : 'm.notice',
        body,
        format: LINK_FORMAT,
        formatted_body:
          `<p>${WORK}</p>\n<p>🔧 <code>read_file</code> [1]</p>\n<p><strong>Paragraph A</strong></p>\n<p>Paragraph A continued</p>\n` +
          (removed ? '' : `<p><a href="${href(firstId)}">Canvas: ${FIRST}</a></p>\n`) +
          `<p>Paragraph B</p>\n<p>🔧 <code>read_dates</code> [2]</p>\n<p><a href="${href(secondId)}">Canvas: ${SECOND}</a></p>\n<p>Paragraph C ${tail}</p>`,
        'io.mindroom.stream_status': complete ? 'completed' : 'streaming',
        'io.mindroom.ai_run': { version: 1, status: complete ? 'completed' : 'running' },
        'io.mindroom.compactions': compactions,
        'io.mindroom.tool_trace': {
          version: 2,
          events: [
            { type: 'tool_call_completed', tool_name: 'read_file', result_preview: 'Options' },
            { type: 'tool_call_completed', tool_name: 'read_dates', result_preview: 'Dates' },
          ],
        },
      };
      if (surface !== 'thread' || !complete || removed) return replaceReply(replyId, next);
      // The final Matrix edit may advertise a sidecar before its complete body is available.
      const sidecar = JSON.stringify(next);
      const media = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=content.json`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${room.agent.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: sidecar,
      });
      expect(media.ok).toBe(true);
      const { content_uri: url } = (await media.json()) as { content_uri: string };
      const mediaPath = (candidate: URL) =>
        candidate.pathname.endsWith(`/download/${url.slice('mxc://'.length)}`);
      const response = deferred<void>();
      let requested = false;
      await context.route(mediaPath, async (route) => {
        if (route.request().method() === 'GET') {
          // The media service worker can make this request outside the Playwright page.
          requested = true;
          await response.promise;
        }
        await route.continue();
      });
      await replaceReply(replyId, {
        msgtype: 'm.file',
        body: 'Response preview without links',
        filename: 'content.json',
        info: { mimetype: 'application/json', size: Buffer.byteLength(sidecar) },
        url,
        'io.mindroom.stream_status': 'completed',
        'io.mindroom.ai_run': next['io.mindroom.ai_run'],
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      return { requested: () => requested, finish: response.resolve };
    };
    await replace('begins');
    const first = reply.getByRole('group', { name: FIRST, exact: true });
    const second = reply.getByRole('group', { name: SECOND, exact: true });
    await expect(first).toBeVisible({ timeout: 20_000 });
    await expect(second).toBeVisible();
    const firstLabel = reply.getByText(`Canvas: ${FIRST}`, { exact: true });
    const secondLabel = reply.getByText(`Canvas: ${SECOND}`, { exact: true });
    await expect(firstLabel).toBeHidden();
    await expect(secondLabel).toBeHidden();
    await expect(row(firstId)).toHaveCount(0);
    await expect(row(secondId)).toHaveCount(0);
    const order = await reply.evaluate((element) =>
      [...element.querySelectorAll('p, [data-inline-canvas]')]
        .map((node) => node.getAttribute('aria-label') ?? node.textContent)
        .filter((text) => /^Paragraph [ABC]|^Choose a /.test(text ?? ''))
    );
    expect(order).toEqual([
      'Paragraph A',
      'Paragraph A continued',
      FIRST,
      'Paragraph B',
      SECOND,
      'Paragraph C begins',
    ]);

    const expectCompactionBetweenCanvases = async () => {
      await expect(reply.locator('[data-compaction-seam]')).toBeVisible();
      expect(
        await reply
          .locator('[data-inline-canvas], [data-compaction-seam]')
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? 'seam'))
      ).toEqual([FIRST, 'seam', SECOND]);
    };
    await expectCompactionBetweenCanvases();

    const outer = first.locator('iframe');
    const original = await outer.elementHandle();
    const input = outer
      .contentFrame()
      .frameLocator('iframe')
      .getByRole('textbox', { name: 'Choice' });
    await input.fill('North region');
    await input.evaluate((element: HTMLInputElement) => {
      element.setSelectionRange(2, 7);
      // This state is intentionally not stored by the Canvas runtime.
      (element.ownerDocument.defaultView as Window & { liveCounter?: number }).liveCounter = 47;
    });
    const unchanged = async () => {
      expect(await outer.evaluate((node, before) => node === before, original)).toBe(true);
      expect(
        await input.evaluate((element: HTMLInputElement) => ({
          value: element.value,
          start: element.selectionStart,
          end: element.selectionEnd,
          focused: element === element.ownerDocument.activeElement,
          counter: (element.ownerDocument.defaultView as Window & { liveCounter?: number })
            .liveCounter,
        }))
      ).toEqual({ value: 'North region', start: 2, end: 7, focused: true, counter: 47 });
      expect(await outer.evaluate((node) => node === document.activeElement)).toBe(true);
    };
    await replace('continues');
    await expect(reply.getByText('Paragraph C continues')).toBeVisible();
    await unchanged();
    const sidecar = await replace('finishes', true);
    if (typeof sidecar !== 'string') {
      try {
        await expect.poll(sidecar.requested, { timeout: 15_000 }).toBe(true);
        await expect(reply.getByText('Paragraph C continues')).toBeVisible();
        await unchanged();
      } finally {
        sidecar.finish();
      }
    }
    await expect(reply.getByText('Paragraph C finishes')).toBeVisible();
    const fold = reply.locator('[data-work-fold]');
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(reply.getByText(WORK)).toHaveCount(0);
    await expectCompactionBetweenCanvases();
    await unchanged();
    await fold.click();
    await expect(reply.getByText(WORK)).toBeVisible();
    expect(await outer.evaluate((node, before) => node === before, original)).toBe(true);
    await fold.click();

    const panel = panelLocator(page, 'canvas');
    await first.getByRole('button', { name: 'Open canvas', exact: true }).click();
    await expect(first.getByText('Shown in the panel')).toBeVisible();
    await expect(outer).toHaveCount(0);
    await expect(
      panel.frameLocator('iframe').frameLocator('iframe').getByRole('textbox')
    ).toHaveValue('North region');
    await closePanel(page, 'canvas');
    await expect(input).toHaveValue('North region');
    await expect(second.locator('iframe')).toHaveCount(1);

    const beforeFind = await outer.elementHandle();
    await page.keyboard.press('ControlOrMeta+f');
    await expectFindLabel(page, replyId, FIRST, 'label');
    await expect(firstLabel).toBeVisible();
    await expect(secondLabel).toBeHidden();
    await expectFindLabel(page, replyId, SECOND, 'label');
    await expect(firstLabel).toBeHidden();
    await expect(secondLabel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(secondLabel).toBeHidden();
    await expect(firstLabel).toBeHidden();
    expect(await outer.evaluate((node, before) => node === before, beforeFind)).toBe(true);
    if (threadId) {
      await input.focus();
      await canvas(
        FIRST,
        { canvas: { title: FIRST, html: '<p>Raw update</p>', raw: true } },
        firstId
      );
      await expect(first.getByRole('button', { name: 'Load update' })).toBeVisible();
      expect(await outer.evaluate((node, before) => node === before, beforeFind)).toBe(true);
    }
    await replace('without the first link', true, true);
    await expect(first).toHaveCount(0);
    await expect(row(firstId).locator('iframe')).toBeVisible();
    const restored = row(firstId).locator('iframe').contentFrame().frameLocator('iframe');
    await expect(restored.getByRole('textbox', { name: 'Choice' })).toHaveValue('North region');
    await expect(row(firstId).locator('[data-canvas-send]')).toHaveCount(0);
    if (threadId) {
      // Returning to the notice keeps its old framing until the requester loads the raw update.
      const returned = row(firstId);
      await expect(returned.locator('[data-canvas-notice-title]')).toHaveCount(0);
      await returned.getByRole('button', { name: 'Load update' }).click();
      await expect(returned.locator('[data-canvas-notice-title]')).toHaveText(FIRST);
    }
    await expect(second.locator('iframe')).toHaveCount(1);
    await expect(row(secondId)).toHaveCount(0);
    if (surface === 'room') {
      await page.goto(`/home/${encodeURIComponent(roomId)}/${encodeURIComponent(secondId)}/`);
      await expect(row(secondId).locator('iframe')).toBeVisible();
      await expect(second).toHaveCount(0);
    }
  });

  test(`Find uses framed Canvas titles instead of authored labels in the ${surface}`, async ({
    page,
    context,
  }) => {
    const { room, threadId } = await openCanvasRoom(context, page, surface);
    const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, threadId);
    const replyId = await beginReply();
    const framed = (title: string) => ({
      canvas: { title, width: 480, html: '<label>Choice <input name="choice"></label>' },
    });
    const original = 'River survey';
    const renamed = 'Reservoir inventory';
    const special = 'Basin [east]';
    const firstId = await canvas(original, framed(original));
    const secondId = await canvas(special, framed(special));
    await replaceReply(replyId, {
      msgtype: 'm.text',
      body: `[Canvas: ${original}](${href(firstId)})\n\n[Canvas](${href(secondId)})`,
      format: LINK_FORMAT,
      formatted_body: `<p><a href="${href(firstId)}">Canvas: ${original}</a></p>
        <p><a href="${href(secondId)}">Canvas</a></p>`,
      'io.mindroom.stream_status': 'completed',
    });
    const reply = row(replyId);
    const titles = reply.locator('[data-canvas-notice-title]');
    await expect(titles).toHaveText([original, special]);
    await expect(row(firstId)).toHaveCount(0);
    await expect(row(secondId)).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+f');
    const expectNoMatch = async (query: string) => {
      await find(page).getByRole('searchbox').fill(query);
      await expect(find(page).getByText('No matches', { exact: true })).toBeVisible();
    };
    await expectNoMatch(renamed);
    const first = reply.getByRole('group', { name: original });
    const input = first.frameLocator('iframe').frameLocator('iframe').getByRole('textbox');
    await input.focus();
    await canvas(renamed, framed(renamed), firstId);
    const update = first.getByRole('button', { name: 'Load update' });
    await expect(update).toBeVisible();
    await expectNoMatch(renamed);
    await expectFindLabel(page, replyId, original, 'title');
    await update.click();
    await expect(titles).toHaveText([renamed, special]);
    await expectFindLabel(page, replyId, renamed, 'title');
    await expectFindLabel(page, replyId, special, 'title');
    await expect(reply.locator('[data-find-active-only]')).toHaveCount(0);
    await expectNoMatch(original);
    await expectNoMatch('Canvas');
  });
}

const FORM = `<form data-mindroom-label="Region chosen">
  <label>Choice <input name="choice"></label>
  <button type="submit">Choose</button>
</form>`;

const SAVING_FORM = `${FORM}<output></output><script>
  document.querySelector('output').value = mindroom.state?.choice ?? '';
  document.querySelector('input').addEventListener('input', (event) => {
    if (event.isTrusted) mindroom.saveState({ choice: event.target.value });
  });
</script>`;

const responses = async ({ roomId, viewer }: PanelRoom) =>
  (
    await matrixFetch<{ chunk: Array<{ sender: string; content: Record<string, unknown> }> }>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=50`,
      { accessToken: viewer.accessToken }
    )
  ).chunk.flatMap(({ sender, content }) =>
    sender === viewer.userId && content['io.mindroom.canvas_response']
      ? [content['io.mindroom.canvas_response']]
      : []
  );

const expectOneAnswer = async (room: PanelRoom, canvasId: string) => {
  await expect
    .poll(() => responses(room))
    .toEqual([
      expect.objectContaining({
        canvas_event_id: canvasId,
        canvas_revision_event_id: canvasId,
        label: 'Region chosen',
        data: { choice: 'North region' },
      }),
    ]);
};

test('restores the panel draft while the original confirmed answer is still uploading', async ({
  page,
  context,
}) => {
  const room = await openPanelRoom(context, page);
  const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, room.rootId);
  const replyId = await beginReply();
  const html = `${SAVING_FORM}<script>
    document.querySelector('form').addEventListener('formdata', ({ formData }) =>
      formData.set('detail', 'Dispatch note. '.repeat(6000)));
  </script>`;
  const canvasId = await canvas(FIRST, { canvas: { title: FIRST, html } });
  await replaceReply(replyId, {
    msgtype: 'm.text',
    body: `[Canvas: ${FIRST}](${href(canvasId)})`,
    format: LINK_FORMAT,
    formatted_body: `<p><a href="${href(canvasId)}">Canvas: ${FIRST}</a></p>`,
    'io.mindroom.stream_status': 'completed',
  });
  const inline = row(replyId).getByRole('group', { name: FIRST, exact: true });
  const form = inline.frameLocator('iframe').frameLocator('iframe');
  const panel = panelLocator(page, 'canvas');
  const finish = deferred<void>();
  const upload = (url: URL) => url.searchParams.get('filename') === 'message-content.json';
  await context.route(upload, async (route) => {
    await finish.promise;
    await route.continue();
  });

  try {
    await form.getByRole('textbox', { name: 'Choice' }).fill('North region');
    await form.getByRole('button', { name: 'Choose' }).click();
    await inline.locator('[data-canvas-inspect]').click();
    const [request] = await Promise.all([
      page.waitForRequest((candidate) => upload(new URL(candidate.url()))),
      inline.locator('[data-canvas-send]').click(),
    ]);
    const payload = request.postDataJSON() as {
      'io.mindroom.canvas_response': { data: { choice: string } };
    };
    expect(payload['io.mindroom.canvas_response'].data.choice).toBe('North region');

    await inline.getByRole('button', { name: 'Open canvas', exact: true }).click();
    await expect(inline.getByText('Shown in the panel')).toBeVisible();
    const panelInput = panel.frameLocator('iframe').frameLocator('iframe').getByRole('textbox');
    await panelInput.fill('South region');
    await closePanel(page, 'canvas');
    await expect(form.getByRole('textbox')).toHaveValue('South region');
    await expect(form.locator('output')).toHaveText('South region');
    expect(await responses(room)).toEqual([]);
  } finally {
    finish.resolve();
  }
  await expect
    .poll(() => responses(room))
    .toEqual([expect.objectContaining({ canvas_event_id: canvasId, label: 'Region chosen' })]);
});

test('keeps a staged standalone Canvas on resume while an untouched Canvas yields', async ({
  page,
  context,
}) => {
  const room = await openPanelRoom(context, page);
  const { agent, roomId, rootId, viewer } = room;
  const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, rootId);
  const runs = (active: boolean) =>
    publishActiveRuns(HOMESERVER, agent, roomId, active ? [rootId] : []);
  await allowActiveRunsState(HOMESERVER, viewer.accessToken, roomId);
  await runs(true);
  const replyId = await beginReply('m.notice');
  // A send acknowledgement doesn't mean this client knows the primary and its live writer yet.
  await expect(row(replyId).getByText('Starting a draft')).toBeVisible();
  const composer = page.locator('[data-editable-name="RoomInput"]').last();
  await composer.fill('Follow-up draft');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveAttribute(
    'aria-haspopup',
    'menu'
  );
  await composer.fill('');
  const canvasId = await canvas(FIRST, { canvas: { title: FIRST, html: FORM } });
  const untouchedId = await canvas(SECOND);
  const progress = (body: string, formatted_body?: string) =>
    replaceReply(replyId, {
      msgtype: 'm.notice',
      body,
      ...(formatted_body && { format: LINK_FORMAT, formatted_body }),
      'io.mindroom.stream_status': 'streaming',
    });
  await progress('Preparing the controls before the pause');
  await expect(row(replyId).getByText('Preparing the controls before the pause')).toBeVisible();
  await expect(row(canvasId)).toHaveCount(0);
  await expect(row(untouchedId)).toHaveCount(0);

  await runs(false);
  await expect(row(untouchedId).locator('iframe')).toBeVisible();
  const standalone = row(canvasId).locator('iframe');
  const original = await standalone.elementHandle();
  const form = standalone.contentFrame().frameLocator('iframe');
  const input = form.getByRole('textbox');
  await input.fill('North region');
  await expect(input).toBeFocused();
  await form.getByRole('button', { name: 'Choose' }).click();
  const send = row(canvasId).locator('[data-canvas-send]');
  await expect(send).toHaveText('Send now');
  await row(canvasId).locator('[data-canvas-inspect]').click();
  await expect(row(canvasId).locator('pre')).toContainText('North region');

  await runs(true);
  await progress('Resumed without a link');
  await expect(row(replyId).getByText('Resumed without a link')).toBeVisible();
  await expect(input).toHaveValue('North region');
  expect(await standalone.evaluate((node, before) => node === before, original)).toBe(true);

  await progress(
    `Where?\n\n[Canvas: ${FIRST}](${href(canvasId)})\n\n[Canvas: ${SECOND}](${href(untouchedId)})`,
    `<p>Where?</p><p><a href="${href(canvasId)}">Canvas: ${FIRST}</a></p>` +
      `<p><a href="${href(untouchedId)}">Canvas: ${SECOND}</a></p>`
  );
  await expect(row(replyId).getByRole('link', { name: `Canvas: ${FIRST}` })).toBeVisible();
  await expect(row(replyId).getByRole('group', { name: SECOND }).locator('iframe')).toBeVisible();
  await expect(row(untouchedId)).toHaveCount(0);
  await expect(page.locator(`iframe[title="${FIRST}"]`)).toHaveCount(1);
  expect(await standalone.evaluate((node, before) => node === before, original)).toBe(true);
  await expect(row(canvasId).locator('[data-canvas-summary]')).toContainText('North region');
  expect(await responses(room)).toEqual([]);
  await send.click();
  await expectOneAnswer(room, canvasId);

  // The original sender is no longer joined, but both notices and the reply remain in history.
  await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/leave`, {
    method: 'POST',
    accessToken: agent.accessToken,
    body: '{}',
  });
  await expect(row(replyId).getByRole('link', { name: `Canvas: ${SECOND}` })).toBeVisible();
  await expect(page.locator('[data-canvas-frame]')).toHaveCount(0);
  await expect(row(canvasId).locator('[data-canvas-send]')).toHaveCount(0);
});

test('restores the displaced Canvas and keeps its staged answer when placements reverse', async ({
  page,
  context,
}) => {
  const room = await openPanelRoom(context, page);
  const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, room.rootId);
  await allowActiveRunsState(HOMESERVER, room.viewer.accessToken, room.roomId);
  await publishActiveRuns(HOMESERVER, room.agent, room.roomId, [room.rootId]);
  const replyId = await beginReply('m.notice');
  const reply = row(replyId);
  await expect(reply.getByText('Starting a draft')).toBeVisible();
  const firstId = await canvas(FIRST, { canvas: { title: FIRST, html: SAVING_FORM } });
  const secondId = await canvas(SECOND);
  const links = [
    [firstId, FIRST],
    [secondId, SECOND],
  ] as const;
  const edit = (order: readonly (readonly [string, string])[]) =>
    replaceReply(replyId, {
      msgtype: 'm.notice',
      body: order
        .map(([id, label]) => `[Canvas: ${label}](${href(id)})`)
        .join('\n\nBetween the choices.\n\n'),
      format: LINK_FORMAT,
      formatted_body: order
        .map(([id, label]) => `<p><a href="${href(id)}">Canvas: ${label}</a></p>`)
        .join('<p>Between the choices.</p>'),
      'io.mindroom.stream_status': 'streaming',
    });
  const expectOrder = async (order: string[]) => {
    await expect
      .poll(() =>
        reply
          .locator('[data-inline-canvas]')
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')))
      )
      .toEqual(order);
    await expect(row(firstId)).toHaveCount(0);
    await expect(row(secondId)).toHaveCount(0);
  };
  const group = (label: string) => reply.getByRole('group', { name: label, exact: true });
  const frame = (label: string) => group(label).locator('iframe');
  const form = (label: string) => frame(label).contentFrame().frameLocator('iframe');
  await edit([links[1]]);
  const retained = await frame(SECOND).elementHandle();
  const untouched = form(SECOND).getByRole('textbox');
  await untouched.evaluate((element: HTMLElement) => {
    element.dataset.original = 'yes';
  });
  await edit(links);
  await expectOrder([FIRST, SECOND]);
  const input = form(FIRST).getByRole('textbox');
  await input.fill('North region');
  await form(FIRST).getByRole('button', { name: 'Choose' }).click();
  const pending = group(FIRST);
  const send = pending.locator('[data-canvas-send]');
  await expect(pending.locator('[data-auto-send]')).toBeVisible();
  await input.fill('South region');

  await edit([links[1], links[0]]);
  await expectOrder([SECOND, FIRST]);
  await expect(input).toHaveValue('South region', { timeout: 5_000 });
  await expect(form(FIRST).locator('output')).toHaveText('South region');
  expect(await frame(SECOND).evaluate((node, before) => node === before, retained)).toBe(true);
  await expect(untouched).toHaveAttribute('data-original', 'yes');
  await expect(pending.locator('[data-canvas-summary]')).toContainText('North region');
  await expect(pending.locator('[data-auto-send]')).toHaveCount(0);
  await page.waitForTimeout(2_800);
  expect(await responses(room)).toEqual([]);
  await input.fill('West region');
  await expect(input).toHaveValue('West region');
  await send.click();
  await expectOneAnswer(room, firstId);
  await edit([links[1]]);
  await expect(group(FIRST)).toHaveCount(0);
  expect(await frame(SECOND).evaluate((node, before) => node === before, retained)).toBe(true);
  await expect(untouched).toHaveAttribute('data-original', 'yes');
});

test('removing a placement returns the same pending answer to the original notice', async ({
  page,
  context,
}) => {
  const room = await openPanelRoom(context, page);
  const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, room.rootId);
  await allowActiveRunsState(HOMESERVER, room.viewer.accessToken, room.roomId);
  await publishActiveRuns(HOMESERVER, room.agent, room.roomId, [room.rootId]);
  const replyId = await beginReply('m.notice');
  const canvasId = await canvas(FIRST, {
    canvas: {
      title: FIRST,
      html: SAVING_FORM,
    },
  });
  await replaceReply(replyId, {
    msgtype: 'm.notice',
    body: `Where?\n\n[Canvas: ${FIRST}](${href(canvasId)})`,
    format: LINK_FORMAT,
    formatted_body: `<p>Where?</p><p><a href="${href(canvasId)}">Canvas: ${FIRST}</a></p>`,
    'io.mindroom.stream_status': 'streaming',
  });
  const form = row(replyId).locator('iframe').contentFrame().frameLocator('iframe');
  await form.getByRole('textbox').fill('North region');
  await form.getByRole('button', { name: 'Choose' }).click();
  await expect(row(replyId).locator('[data-auto-send]')).toBeVisible();
  await expect(row(replyId).locator('[data-canvas-send]')).toHaveText('Send now');
  await expect(row(canvasId)).toHaveCount(0);
  // The living draft may change while the snapshot waits, but the edit must preserve both.
  await form.getByRole('textbox').fill('South region');
  await expect(row(replyId).locator('[data-auto-send]')).toBeVisible();

  await replaceReply(replyId, {
    msgtype: 'm.text',
    body: 'The placement was removed.',
    'io.mindroom.stream_status': 'completed',
  });
  await expect(row(replyId).getByText('The placement was removed.')).toBeVisible();
  await expect(row(replyId).locator('iframe')).toHaveCount(0);
  await expect(row(canvasId).locator('iframe')).toBeVisible();
  await expect(page.locator(`iframe[title="${FIRST}"]`)).toHaveCount(1);
  await expect(row(canvasId).locator('[data-canvas-summary]')).toContainText('North region');
  await expect(row(canvasId).locator('[data-canvas-send]')).toHaveText('Send now');
  await expect(row(canvasId).locator('[data-canvas-send]')).toBeEnabled();
  await expect(row(canvasId).locator('[data-auto-send]')).toHaveCount(0);
  await page.waitForTimeout(2_800);
  expect(await responses(room)).toEqual([]);
  const restored = row(canvasId).locator('iframe').contentFrame().frameLocator('iframe');
  await expect(restored.getByRole('textbox')).toHaveValue('South region');
  await expect(restored.locator('output')).toHaveText('South region');
  await row(canvasId).locator('[data-canvas-inspect]').click();
  expect(JSON.parse((await row(canvasId).locator('pre').textContent()) ?? '')).toEqual({
    choice: 'North region',
  });
  await row(canvasId).locator('[data-canvas-send]').click();
  await expectOneAnswer(room, canvasId);
});

for (const enabled of [true, false]) {
  test(`keeps ordinary fallbacks with Canvas ${enabled ? 'enabled' : 'disabled'}`, async ({
    page,
    context,
  }) => {
    const room = await openPanelRoom(context, page, { canvas: { enabled } });
    const { row, beginReply, canvas, href, replaceReply } = fixture(page, room, room.rootId);
    const replyId = await beginReply();
    const missing = await canvas('Missing placement');
    const other = await canvas('For another member', { requester_id: room.agent.userId });
    const legacy = await canvas('Legacy notice', { reply_id: undefined });
    const links: (readonly [string, string])[] = [
      [other, 'Canvas for another member'],
      [legacy, 'Legacy Canvas link'],
    ];
    const shownLinks = enabled ? links : [...links, [missing, 'Disabled Canvas link'] as const];
    if (enabled) {
      await expect(row(legacy).locator('iframe')).toBeVisible();
      await page.reload();
      await expect(row(replyId).getByText('Starting a draft')).toBeVisible();
      await expect(row(missing).locator('iframe')).toBeVisible();
      await allowActiveRunsState(HOMESERVER, room.viewer.accessToken, room.roomId);
      await publishActiveRuns(HOMESERVER, room.agent, room.roomId, [room.rootId]);
    }
    const replace = (status: string, lead: string, targets = shownLinks) =>
      replaceReply(replyId, {
        msgtype: status === 'streaming' ? 'm.notice' : 'm.text',
        format: LINK_FORMAT,
        body: `${lead}\n\n${targets.map(([id, label]) => `[${label}](${href(id)})`).join('\n\n')}`,
        formatted_body: `<p>${lead}</p>${targets.map(([id, label]) => `<p><a href="${href(id)}">${label}</a></p>`).join('')}`,
        'io.mindroom.stream_status': status,
      });
    await replace('streaming', 'Draft with links');
    await expect(row(replyId).getByText('Draft with links')).toBeVisible();
    for (const [, label] of shownLinks) {
      await expect(row(replyId).getByRole('link', { name: label })).toBeVisible();
    }
    await expect(row(replyId).locator('iframe')).toHaveCount(0);
    await expect(row(other).locator('iframe')).toHaveCount(0);
    if (!enabled) {
      await expect(
        row(missing).getByRole('button', { name: 'Ask for a text version' })
      ).toBeVisible();
      await expect(row(legacy).locator('iframe')).toHaveCount(0);
      return;
    }
    await expect(row(legacy).locator('iframe')).toBeVisible();
    await expect(row(missing).locator('iframe')).toBeVisible();
    const removable = await canvas('Live placement');
    await replace('streaming', 'Draft with a placement', [
      ...shownLinks,
      [removable, 'Live placement'],
    ]);
    await expect(
      row(replyId).getByRole('group', { name: 'Live placement' }).locator('iframe')
    ).toBeVisible();
    await expect(row(removable)).toHaveCount(0);
    await replace('streaming', 'Draft after removing a placement');
    await expect(row(replyId).getByRole('group', { name: 'Live placement' })).toHaveCount(0);
    await expect(row(removable).locator('iframe')).toBeVisible();
    await replace('stopped', 'Stopped without a placement');
    await expect(row(replyId).getByText('Stopped without a placement')).toBeVisible();
    await expect(row(missing).locator('iframe')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+f');
    await expectFindLabel(page, replyId, 'Canvas for another member', 'link');
    await page.keyboard.press('Escape');
    const panel = panelLocator(page, 'canvas');
    await expect(panel).toHaveCount(0);
    await row(other).getByRole('button', { name: 'Open canvas', exact: true }).click();
    await expect(panel.locator('iframe[title="For another member"]')).toBeVisible();
    await expect(row(other).locator('iframe')).toHaveCount(0);
  });
}
