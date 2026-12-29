import { setComposerFiles } from '../helpers/attachFiles';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { expectLoggedInShellStable, loginWithPassword } from '../helpers/auth';
import { registerDisposableUser } from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  joinRoom,
  loginToMatrix,
  sendRoomMessage,
} from '../helpers/matrix';

const main = (page: Page) => page.getByTestId('thread-column');
const side = (page: Page) => page.getByTestId('second-thread-panel');
const card = (page: Page, id: string) =>
  page.locator(`[data-space-threads-list] [data-thread-root-id="${id}"]`);
const composer = (pane: Locator) => pane.locator('[data-editable-name="RoomInput"]');
const banner = (pane: Locator) => pane.locator('[data-thread-context-banner]');
const row = (pane: Locator, id: string) => pane.locator(`[data-message-id="${id}"]`);

const scroller = (pane: Locator) => pane.locator('[data-thread-header-scroller]');
const readingPlace = (pane: Locator) =>
  scroller(pane).evaluate((area) => {
    // The sticky wrapper still bounds the rows when native scroll padding excludes it on focus.
    const top = area.querySelector('[data-thread-header]')?.getBoundingClientRect().bottom;
    const rows = area.querySelector('[data-timeline-rows]');
    if (top === undefined || !rows || getComputedStyle(rows).visibility !== 'visible') return null;
    const { bottom } = area.getBoundingClientRect();
    for (const message of rows.querySelectorAll('[data-message-id]')) {
      const rect = message.getBoundingClientRect();
      if (rect.bottom > top && rect.top < bottom) {
        return { id: message.getAttribute('data-message-id')!, offset: rect.top - top };
      }
    }
    return null;
  });

type DragOptions = { header?: boolean; cancel?: boolean; beforeDrop?: () => Promise<void> };
const drag = async (
  page: Page,
  source: Locator,
  { header = false, cancel = false, beforeDrop }: DragOptions = {}
) => {
  const dropZone = page.getByTestId('second-thread-drop-zone');
  const from = (await source.boundingBox())!;
  const x = from.x + from.width / 3;
  const y = from.y + (header ? 6 : from.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 30, y + 5, { steps: 5 });
  await expect(dropZone).toBeVisible();
  const to = (await dropZone.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await expect(dropZone).toHaveAttribute('data-over', 'true');
  if (cancel) await page.keyboard.press('Escape');
  else if (beforeDrop) await beforeDrop();
  await page.mouse.up();
  await expect(dropZone).toHaveCount(0);
};

const replyContent = (root: string, body: string) => ({
  msgtype: 'm.text',
  body,
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: root,
    is_falling_back: true,
    'm.in_reply_to': { event_id: root },
  },
});

const threadLink = (label: string, roomId: string, eventId: string) => {
  const href = `https://matrix.to/#/${roomId}/${eventId}`;
  return {
    body: `[${label}](${href})`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="${href}">${label}</a>`,
  };
};

const replyTo = async (target: Locator) => {
  await target.hover();
  await target.getByRole('button', { name: 'Reply', exact: true }).click();
};

for (const scope of ['global', 'space'] as const) {
  test(`keeps a thread and uses one cross-room second column in ${scope} All Threads`, async ({
    page,
  }) => {
    test.skip(!hasPrimaryCredentials(), 'Local Matrix accounts required');
    test.slow();
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const { accessToken, userId } = await loginToMatrix(
      homeserver,
      credentials.username,
      credentials.password
    );
    const source = `Paper workshop ${scope}`;
    const writer =
      scope === 'global'
        ? await registerDisposableUser(
            `ink_writer_${Date.now().toString(36)}`,
            'test-paper-ink-only',
            { homeserver }
          )
        : undefined;
    const roomA = await createPrivateRoom(homeserver, accessToken, {
      name: source,
      invite: writer ? [writer.userId] : undefined,
    });
    if (writer) await joinRoom(homeserver, writer.accessToken, roomA);
    const roomB = await createPrivateRoom(homeserver, accessToken, {
      name: `Ink workshop ${scope}`,
    });
    let path = '/threads/';
    if (scope === 'space') {
      const spaceId = await createPrivateSpace(homeserver, accessToken, { name: 'Drafting club' });
      await addRoomToSpace(homeserver, accessToken, spaceId, roomA);
      await addRoomToSpace(homeserver, accessToken, spaceId, roomB);
      path = `/${encodeURIComponent(spaceId)}/threads/`;
    }
    const makeThread = async (
      roomId: string,
      title: string,
      length: number,
      link?: ReturnType<typeof threadLink>
    ) => {
      const root = await sendRoomMessage(homeserver, accessToken, roomId, {
        msgtype: 'm.text',
        body: title,
      });
      const ids = [];
      for (let i = 1; i <= length; i += 1) {
        ids.push(
          await sendRoomMessage(homeserver, accessToken, roomId, {
            ...replyContent(
              root,
              `${title} note ${i}\n${'Examples of paper and ink on the drawing board. '.repeat(7)}`
            ),
            ...(i === length && link),
          })
        );
      }
      return { root, ids };
    };
    const b = await makeThread(roomB, 'Mix blue ink', 2);
    const a = await makeThread(
      roomA,
      'Fold a paper lantern',
      scope === 'global' ? 20 : 1,
      threadLink('Jump to the ink thread', roomB, b.ids[0]!)
    );
    const linkedLanternReply = a.ids[3];
    if (linkedLanternReply) {
      await sendRoomMessage(homeserver, accessToken, roomB, {
        ...replyContent(b.root, ''),
        ...threadLink('Read a lantern reply', roomA, linkedLanternReply),
      });
    }
    const ordinary = await makeThread(roomB, 'Wash the ink brushes', 1);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await loginWithPassword(page, { homeserver, ...credentials });
    await expectLoggedInShellStable(page);
    // A legacy room map must not restore an arbitrary thread into the global column.
    await page.evaluate(
      ({ owner, room, root }) => {
        localStorage.setItem(`mindroom.secondThread:${owner}`, JSON.stringify({ [room]: root }));
      },
      { owner: userId, room: roomB, root: ordinary.root }
    );
    await page.goto(path);
    await expect(card(page, a.root)).toBeVisible({ timeout: 30_000 });
    const listUrl = page.url();
    await expect(side(page)).toHaveCount(0);
    const openBeside = async (id: string) => {
      await card(page, id).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Open in second column' }).click();
    };
    const back = () =>
      banner(main(page)).getByRole('button', { name: 'Back', exact: true }).click();
    const addressed = (rootId: string) =>
      expect(page).toHaveURL((url) => url.searchParams.get('threadId') === rootId);

    await openBeside(a.root);
    await expect(row(side(page), a.ids.at(-1)!)).toBeVisible();
    await card(page, b.root).click();
    await expect(row(main(page), b.ids[1]!)).toBeVisible();
    await expect(row(side(page), a.ids.at(-1)!)).toBeVisible();
    await back();
    await expect(page).toHaveURL(listUrl);
    await expect(row(side(page), a.ids.at(-1)!)).toBeVisible();

    // A link in the kept pane starts at the overview, even though its source is a conversation.
    await side(page).getByText('Jump to the ink thread', { exact: true }).click();
    await addressed(b.root);
    await expect(row(main(page), b.ids[0]!)).toBeInViewport();
    await expect(row(side(page), a.ids.at(-1)!)).toBeVisible();
    if (linkedLanternReply) {
      await side(page).hover();
      await page.mouse.wheel(0, -1050);
      await expect(side(page).getByRole('button', { name: 'Jump to Latest' })).toBeVisible();
      await main(page).getByText('Read a lantern reply', { exact: true }).click();
      await addressed(a.root);
      await expect(row(main(page), linkedLanternReply)).toBeInViewport();
      await expect(side(page)).toHaveCount(0);
      const latest = main(page).getByRole('button', { name: 'Jump to Latest', exact: true });
      await latest.click();
      await addressed(a.root);
      await expect(row(main(page), a.ids.at(-1)!)).toBeInViewport();
      await expect(latest).toBeHidden();
    }
    await back();
    await expect(page).toHaveURL(listUrl);
    await expect(side(page)).toHaveCount(1);
    await side(page).getByRole('button', { name: 'Close thread', exact: true }).click();
    await expect(side(page)).toHaveCount(0);

    await openBeside(b.root);
    await expect(row(side(page), b.ids[1]!)).toBeVisible();
    await expect(page).toHaveURL(listUrl);
    if (scope === 'global') {
      const reply = row(side(page), b.ids[1]!);
      await reply.hover();
      await reply.getByRole('button', { name: 'Edit Message', exact: true }).click();
      const editor = reply.getByRole('textbox', { name: 'Edit Message', exact: true });
      const marker = 'Try a cooler shade of blue';
      await expect(editor).toBeFocused();
      await editor.press('ControlOrMeta+a');
      await page.keyboard.insertText(marker);
      await expect(editor).toHaveText(marker);

      const notice = page.getByText('Finish or cancel your current work, then try again.', {
        exact: true,
      });
      await card(page, a.root).click({ modifiers: ['ControlOrMeta'] });
      await expect(editor).toHaveText(marker);
      await expect(notice).toBeVisible();
      await expect(page).toHaveURL(listUrl);
      await reply.getByRole('button', { name: 'Cancel', exact: true }).click();
      await card(page, a.root).click({ modifiers: ['ControlOrMeta'] });
      await expect(row(side(page), a.ids.at(-1)!)).toBeVisible();
      await expect(notice).toHaveCount(0);
    }
    await side(page).getByRole('button', { name: 'Close thread', exact: true }).click();
    await expect(side(page)).toHaveCount(0);

    if (scope === 'space') {
      await drag(page, card(page, b.root));
      await expect(row(side(page), b.ids[1]!)).toBeVisible();
      await side(page).getByRole('button', { name: 'Close thread', exact: true }).click();
      await expect(side(page)).toHaveCount(0);
    }
    await card(page, b.root).click({ modifiers: ['ControlOrMeta'] });
    await expect(row(side(page), b.ids[1]!)).toBeVisible();
    await expect(page).toHaveURL(listUrl);
    await side(page).getByRole('button', { name: 'Close thread', exact: true }).click();
    await expect(side(page)).toHaveCount(0);
    await card(page, b.root).focus();
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(row(side(page), b.ids[1]!)).toBeVisible();
    await expect(page).toHaveURL(listUrl);
    await side(page).getByRole('button', { name: 'Close thread', exact: true }).click();
    await expect(side(page)).toHaveCount(0);

    await card(page, a.root).click();
    await expect(main(page)).toHaveAttribute('data-filled', 'true');
    const header = banner(main(page));
    const options = header.getByRole('button', { name: 'Thread options' });
    const keep = header.getByRole('button', { name: 'Keep on the side' });
    const swap = header.getByRole('button', { name: 'Swap sides' });
    await expect(options).toBeVisible();
    await expect(keep.or(swap)).toHaveCount(0);
    if (scope === 'global') {
      const rootTitle = banner(main(page)).locator('[data-thread-context-root-title]');
      await expect(rootTitle).toHaveAttribute('data-thread-title-edit', '');
      await rootTitle.hover();
      await page.mouse.down();
      await expect(banner(main(page))).not.toHaveAttribute('draggable', 'true');
      await page.mouse.up();

      const reply = a.ids[19]!;
      await replyTo(row(main(page), reply));
      await composer(main(page)).fill('A separate lantern draft');
      await setComposerFiles(
        page,
        [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Paper notes') }],
        main(page)
      );
      await expect(main(page).getByText('notes.txt', { exact: true })).toBeVisible();
      await row(main(page), reply).hover();
      const scrollTop = () => scroller(main(page)).evaluate((element) => element.scrollTop);
      const beforeWheel = await scrollTop();
      await page.mouse.wheel(0, -700);
      await expect.poll(scrollTop).toBeLessThan(beforeWheel);

      await options.focus();
      const readingAt = await readingPlace(main(page));
      if (!readingAt) throw new Error('No readable message after scrolling up');
      const expectedPlace = { id: readingAt.id, offset: expect.closeTo(readingAt.offset, 0) };

      await drag(page, banner(main(page)), { header: true, cancel: true });
      expect(await readingPlace(main(page)), 'after cancelling the drag').toEqual(expectedPlace);
      await expect(keep.or(swap)).toHaveCount(0);
      await expect(side(page)).toHaveCount(0);
      await drag(page, banner(main(page)), {
        header: true,
        beforeDrop: async () => {
          expect(await readingPlace(main(page)), 'just before dropping').toEqual(expectedPlace);
        },
      });
      await expect(page).toHaveURL(listUrl);
      await expect.poll(() => readingPlace(side(page))).toEqual(expectedPlace);
      await expect(side(page).getByText('notes.txt', { exact: true })).toBeVisible();
      await expect(composer(side(page))).toHaveText('A separate lantern draft');
      await expect(side(page).getByRole('button', { name: 'Cancel reply' })).toBeVisible();

      const jump = side(page).getByRole('button', { name: 'Jump to Latest', exact: true });
      // The staged file and reply make the dock tall; use the button's keyboard action.
      await jump.press('Enter');
      await expect(page).toHaveURL(listUrl);
      await expect(row(side(page), reply)).toBeInViewport();
      await expect(jump).toBeHidden();
      await expect(side(page)).toHaveCount(1);
      await side(page).hover();
      await page.mouse.wheel(0, -700);
      await expect(jump).toBeVisible();
    } else {
      await options.click();
      await page.getByRole('menuitem', { name: 'Keep on the side' }).click();
    }
    await expect(page).toHaveURL(listUrl);
    await expect(side(page).getByText(source, { exact: true })).toBeVisible();
    await card(page, b.root).click();
    await expect(row(main(page), b.ids[1]!)).toBeVisible();
    await expect(side(page)).toHaveCount(1);
    await expect(side(page).getByText(source, { exact: true })).toBeVisible();
    await expect(side(page).getByText('Wash the ink brushes', { exact: true })).toHaveCount(0);
    await expect(keep).toHaveCount(0);
    await expect(main(page).getByText('notes.txt', { exact: true })).toHaveCount(0);
    if (writer) {
      // A new reply arrives below the side reader's viewport. Escape there acknowledges A,
      // not the addressed B. Both the request URL and Matrix's receipt scope must name A.
      const update = 'Try a thinner sheet of paper';
      const sync = page.waitForResponse(
        async (response) =>
          response.ok() &&
          new URL(response.url()).pathname.endsWith('/sync') &&
          (await response.text()).includes(update)
      );
      const tail = await sendRoomMessage(
        homeserver,
        writer.accessToken,
        roomA,
        replyContent(a.root, update)
      );
      await sync;
      await composer(side(page)).focus();
      const receipt = page.waitForResponse((response) => {
        const path = decodeURIComponent(new URL(response.url()).pathname);
        return (
          response.ok() &&
          path.includes(`/rooms/${roomA}/receipt/`) &&
          path.endsWith(`/${tail}`) &&
          (response.request().postDataJSON() as { thread_id?: string } | null)?.thread_id === a.root
        );
      });
      await page.keyboard.press('Escape');
      await receipt;
      await expect(row(main(page), b.ids[1]!)).toBeVisible();
      await replyTo(row(main(page), b.ids[1]!));
      await composer(main(page)).fill('B separate ink draft');
    }

    if (scope === 'global') await swap.click();
    else await side(page).getByRole('button', { name: 'Swap sides' }).click();
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(a.root).replaceAll('$', '\\$')));
    await expect(row(side(page), b.ids[1]!)).toBeVisible();
    if (scope === 'global') {
      await expect(composer(side(page))).toHaveText('B separate ink draft');
      await expect(side(page).getByRole('button', { name: 'Cancel reply' })).toBeVisible();
      await expect(composer(main(page))).toHaveText('A separate lantern draft');
      await expect(main(page).getByText('notes.txt', { exact: true })).toBeVisible();
    } else await composer(side(page)).fill('B separate ink draft');
    const sent = page.waitForResponse(
      (response) =>
        response.ok() &&
        decodeURIComponent(new URL(response.url()).pathname).includes(
          `/rooms/${roomB}/send/m.room.message/`
        ) &&
        (response.request().postDataJSON() as { body?: string }).body === 'B separate ink draft'
    );
    await composer(side(page)).press('Enter');
    if (writer) {
      expect((await sent).request().postDataJSON()).toMatchObject({
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: b.root,
          'm.in_reply_to': { event_id: b.ids[1] },
        },
      });
    } else await sent;
    await expect(side(page).getByText('B separate ink draft', { exact: true })).toBeVisible();
    await expect(main(page).getByText('B separate ink draft', { exact: true })).toHaveCount(0);
    await banner(main(page)).getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(listUrl);
    await expect(side(page)).toHaveCount(1);
    await expect(side(page).getByText('B separate ink draft', { exact: true })).toBeVisible();
    await page.reload();
    await expect(row(side(page), b.ids[1]!)).toBeVisible({ timeout: 30_000 });
    await expect(composer(side(page))).not.toBeFocused();

    if (scope === 'space') {
      await page.setViewportSize({ width: 790, height: 840 });
      await expect(side(page)).toHaveCount(0);
      const recovery = page.getByTestId('second-thread-recovery');
      await expect(
        recovery.getByRole('button', { name: 'Open side thread: Mix blue ink' })
      ).toBeVisible();
      const strip = (await recovery.boundingBox())!;
      const list = (await card(page, a.root).boundingBox())!;
      expect(strip.width).toBeLessThanOrEqual(44);
      expect(list.x + list.width).toBeLessThanOrEqual(strip.x);
      await page.setViewportSize({ width: 1680, height: 900 });
      await expect(side(page)).toBeVisible();
      await page.setViewportSize({ width: 790, height: 840 });
      await recovery.getByRole('button', { name: 'Open side thread: Mix blue ink' }).focus();
      await page.keyboard.press('Tab');
      await expect(recovery.getByRole('button', { name: 'Close thread' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(recovery).toHaveCount(0);
      await expect(
        page.locator('[data-panel-row] > [tabindex="-1"]').filter({ has: card(page, a.root) })
      ).toBeFocused();
      await page.setViewportSize({ width: 1680, height: 900 });
      await openBeside(b.root);
      await expect(side(page)).toBeVisible();
    }
    await side(page).getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(row(main(page), b.ids[1]!)).toBeVisible();
    await expect(side(page)).toHaveCount(0);
    await back();
    await expect(page).toHaveURL(listUrl);
    await expect(row(side(page), b.ids[1]!)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(keep).toHaveCount(0);
    await expect(page.getByTestId('second-thread-recovery')).toHaveCount(0);
    if (scope === 'global') {
      // The ordinary palette jump must push on phones, not replace the overview-opened A.
      await page.goto(listUrl);
      await card(page, a.root).click();
      await addressed(a.root);
      const mac = await page.evaluate(() => /Mac|iPod|iPhone|iPad/.test(navigator.platform));
      await page.keyboard.press(mac ? 'Meta+k' : 'Control+k');
      const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
      await palette.getByRole('combobox').fill('Mix blue ink');
      await palette.getByRole('option').filter({ hasText: 'Mix blue ink' }).first().click();
      await addressed(b.root);
      await page.goBack();
      await addressed(a.root);
    }
  });
}
