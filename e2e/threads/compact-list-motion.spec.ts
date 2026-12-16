import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  addRoomToSpace,
  createDefaultThreadFilterState,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { expectRoomCompact } from '../helpers/roomViewSwitch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// The Compact cards show what a change does to them (src/app/ui/listMotion.tsx): a card whose
// thread got a reply glides to the top, a new thread's card fades in there, and a card that left
// (a thread resolved while the filter hides resolved ones) gets a check and folds while the cards
// under it close the gap. Each card moves by the element inside the one the scroll position is
// measured on, so that one stays at rest. The card of a thread that just got a reply also tints
// once, and hiding the filter bar glides every card up to where that leaves it. A row that plays
// costs the list no layout. Set LIST_MOTION_SHOTS=<dir> to save a frame of each change with the
// motion slowed to a tenth.
const PASSWORD = 'compact-list-motion-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.LIST_MOTION_SHOTS;
const THREAD_COUNT = 8;
const TOPICS = [
  'The export to CSV drops the last column',
  'Password reset emails arrive twice',
  'The calendar sync skips late events',
  'The chart legend is unreadable in the dark theme',
];

type Play = {
  card: string;
  left: boolean;
  hidden: boolean;
  hasIds?: boolean;
  anchor: boolean;
  raised: boolean;
  property?: string;
  /** The pseudo-element it played on, as the card's tint does. */
  pseudo?: string;
};

const CARDS = '[data-compact-room-view] [data-motion-row] [data-thread-root-id]';
const DEPARTURE = '[data-resolve-return-departure]';

/** The root IDs of the cards, top to bottom. */
const cardOrder = (page: Page) =>
  page
    .locator(CARDS)
    .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-thread-root-id') ?? ''));

/** Records browser events even when a short transition ends before the next Playwright call. */
const recordPlays = (page: Page) =>
  page.addInitScript((departureSelector) => {
    const plays: Play[] = [];
    Object.assign(window, { listMotionPlays: plays });
    const record = (event: AnimationEvent | TransitionEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const copy = target.closest(departureSelector);
      if (!copy && !target.closest('[data-compact-room-view]')) return;
      const anchor = target.hasAttribute('data-scroll-anchor');
      const source = copy ?? target;
      const left = source.hasAttribute('inert');
      let property = 'propertyName' in event ? event.propertyName : undefined;
      const tint = target.hasAttribute('data-thread-root-id') && event.pseudoElement === '::after';
      if (copy) {
        if (!('animationName' in event)) return;
        const check =
          event.pseudoElement === '::before' &&
          getComputedStyle(target, '::before').maskImage.startsWith('url(');
        const fold =
          !event.pseudoElement &&
          target.parentElement === copy &&
          getComputedStyle(target).clipPath.startsWith('inset(');
        if (!check && !fold) return;
        property = check ? 'check' : 'fold';
      } else if (!anchor && !left && !tint && !target.hasAttribute('data-motion-row')) return;
      const card = copy
        ? copy.textContent
        : (target.getAttribute('data-thread-root-id') ??
          target.querySelector('[data-thread-root-id]')?.getAttribute('data-thread-root-id'));
      if (!card) return;
      const ids = '[id], [data-thread-root-id]';
      plays.push({
        card,
        left,
        hidden: source.getAttribute('aria-hidden') === 'true',
        hasIds: copy ? copy.matches(ids) || !!copy.querySelector(ids) : undefined,
        anchor,
        raised: Number(target.style.zIndex) > 0,
        property,
        pseudo: event.pseudoElement,
      });
    };
    document.addEventListener('transitionrun', record);
    document.addEventListener('animationstart', record);
    document.addEventListener('animationend', ({ target, pseudoElement }) => {
      if (!(target instanceof HTMLElement) || pseudoElement !== '::before') return;
      const copy = target.closest(departureSelector);
      if (copy && getComputedStyle(target, '::before').maskImage.startsWith('url('))
        copy.setAttribute('data-test-check-drawn', '');
    });
  }, DEPARTURE);

const motionPlays = (page: Page, clear = false) =>
  page.evaluate((reset) => {
    const { listMotionPlays: plays } = window as unknown as { listMotionPlays: Play[] };
    return reset ? plays.splice(0) : plays;
  }, clear);

const playsOf = (plays: Play[], card: string, property: string) =>
  plays.filter((play) => play.card === card && play.property === property);

// High enough to show every card: only cards in view play.
test.use({ viewport: { width: 1280, height: 1100 }, video: 'off' });

test.describe('the Compact cards in motion', () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');
  });

  test('a card glides up, one fades in, a resolved one checks and folds @webkit', async ({
    page,
    browserName,
  }) => {
    test.setTimeout(180_000);
    const reader = await registerDisposableUser(`clm_reader_${RUN}`, PASSWORD);
    const agent = await registerAgentAccount(HOMESERVER, 'helper_motion');
    const roomId = await createRoom(HOMESERVER, reader.accessToken, {
      name: 'Support queue',
      invite: [agent.userId],
    });
    await joinRoom(HOMESERVER, agent.accessToken, roomId);
    const rootIds: string[] = [];
    for (let index = 0; index < THREAD_COUNT; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Ticket ${500 + index}: ${TOPICS[index % TOPICS.length] ?? ''}.`,
      });
      // eslint-disable-next-line no-await-in-loop
      await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Looking into ticket ${500 + index} now.`,
        ...threadRelation(rootId),
      });
      rootIds.push(rootId);
    }

    await recordPlays(page);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    // Resolved threads leave the list.
    await seedRoomOverviewState({
      page,
      roomId,
      userId: reader.userId,
      viewMode: 'compact',
      filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);
    await expectRoomCompact(page, true, 60_000);
    const view = page.locator('[data-compact-room-view]');
    await expect(view).toHaveAttribute('data-compact-card-count', String(THREAD_COUNT), {
      timeout: 60_000,
    });
    // The pointer away from the cards, which it would hold in their order.
    await page.mouse.move(5, 5);
    // A row that plays must not have the browser lay out the list. A row that became a stacking
    // context only while it played did, when the play started and when it ended: 20 to 25 ms
    // each time in a list of 600 cards. Other work may lay out the page meanwhile, so one play
    // without a layout is enough.
    if (browserName === 'chromium') {
      const metrics = await page.context().newCDPSession(page);
      await metrics.send('Performance.enable');
      const layouts = async () => {
        const count = (await metrics.send('Performance.getMetrics')).metrics.find(
          ({ name }) => name === 'LayoutCount'
        );
        if (!count) throw new Error('Chromium did not report LayoutCount');
        return count.value;
      };
      const row = view.locator('[data-motion-row]').nth(2);
      await expect(async () => {
        const before = await layouts();
        await row.evaluate(async (element: HTMLElement) => {
          const { transition, translate } = element.style;
          try {
            element.style.transition = 'none';
            element.style.translate = '0px 20px';
            getComputedStyle(element).getPropertyValue('translate');
            element.style.transition = 'translate 120ms linear';
            element.style.translate = 'none';
            const glide = element
              .getAnimations()
              .find(
                (animation) =>
                  animation instanceof CSSTransition && animation.transitionProperty === 'translate'
              );
            if (!glide) throw new Error('No CSS translate transition on the row');
            await glide.finished;
          } finally {
            element.style.transition = transition;
            element.style.translate = translate;
          }
          await new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          });
        });
        expect((await layouts()) - before, 'layouts while a row played').toBe(0);
      }).toPass({ timeout: 20_000 });
      await metrics.detach();
    }
    const slow =
      SHOTS && browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined;
    await slow?.send('Animation.enable');
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
    const shot = async (name: string) => {
      if (!SHOTS || !slow) return;
      // Within the second after which the list ends a play the browser has not ended.
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${SHOTS}/${name}.png` });
    };
    await motionPlays(page, true);

    // 1. A reply in the oldest visible thread: its card glides to the top.
    const oldest = rootIds[0] ?? '';
    await expect(view.locator(`[data-thread-root-id="${oldest}"]`)).toBeInViewport();
    await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Found it: the exporter does not quote commas.',
      ...threadRelation(oldest),
    });
    await expect.poll(async () => (await cardOrder(page))[0], { timeout: 30_000 }).toBe(oldest);
    await expect(async () => {
      const moved = await motionPlays(page);
      expect(playsOf(moved, oldest, 'translate'), 'the card that moved up').toMatchObject([
        { raised: true },
      ]);
      expect(playsOf(moved, oldest, 'z-index'), 'stacking order does not animate').toEqual([]);
      expect(playsOf(moved, rootIds[1] ?? '', 'translate'), 'a card it passed').toHaveLength(1);
      expect(
        moved.filter((play) => play.anchor),
        'plays on a measured element'
      ).toEqual([]);
      expect(
        moved.filter((play) => play.card === oldest && play.pseudo === '::after'),
        'the tint of the card whose thread just got a reply'
      ).toHaveLength(1);
    }).toPass({ timeout: 10_000 });
    await shot('1-reply-moves-up');

    // 2. The agent starts a thread: its card fades in at the top.
    await motionPlays(page, true);
    const fresh = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Update: the deploy of build 1302 finished.',
    });
    await expect.poll(async () => (await cardOrder(page))[0], { timeout: 30_000 }).toBe(fresh);
    await expect(async () => {
      const entered = await motionPlays(page);
      expect(playsOf(entered, fresh, 'opacity'), 'the new card fades in').toHaveLength(1);
      expect(playsOf(entered, oldest, 'translate'), 'the card under it glides').toHaveLength(1);
    }).toPass({ timeout: 10_000 });
    await shot('2-new-card-enters');

    // 3. A resolved thread leaves: its card gets a check, folds, then is gone.
    // Slowing the fold would put its CSS delay beyond the copy's cleanup timer.
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 1 });
    await motionPlays(page, true);
    const resolved = (await cardOrder(page))[2] ?? '';
    const ticket = `Ticket ${500 + rootIds.indexOf(resolved)}:`;
    const shell = page.locator(`[data-scroll-anchor="${resolved}"]`);
    await shell.hover();
    await shell.locator('[data-compact-thread-resolve="true"]').click();
    if (slow && SHOTS) {
      // Capture the fully drawn check before the fold starts clipping the card.
      await page.waitForFunction(
        (selector) => document.querySelector(selector) !== null,
        `${DEPARTURE}[data-test-check-drawn]`,
        { timeout: 10_000 }
      );
      await page.screenshot({ path: `${SHOTS}/3-resolved-card-leaves.png` });
    }
    await expect(view).toHaveAttribute('data-compact-card-count', String(THREAD_COUNT), {
      timeout: 30_000,
    });
    await expect(async () => {
      const departure = (await motionPlays(page)).filter(({ card }) => card.includes(ticket));
      expect(departure, 'the ID-free leaving card checks and folds').toMatchObject([
        { property: 'check', left: true, hidden: true, hasIds: false },
        { property: 'fold', left: true, hidden: true, hasIds: false },
      ]);
    }).toPass({ timeout: 10_000 });
    await expect(page.locator(DEPARTURE)).toHaveCount(0);
    await expect(page.locator('[data-compact-room-view] [inert]')).toHaveCount(0);
    expect(await cardOrder(page)).not.toContain(resolved);

    // 4. The header's filter button hides the bar: the cards glide up to where that leaves them.
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
    await motionPlays(page, true);
    await page.locator('[data-thread-filter-bar-toggle]').first().click();
    await expect
      .poll(async () => playsOf(await motionPlays(page), fresh, 'translate').length, {
        message: 'the first card glides up',
        timeout: 10_000,
      })
      .toBe(1);
    await shot('4-filter-bar-hides');
  });

  for (const focused of [false, true]) {
    test(
      focused
        ? 'honors the focused room address on a POP after Resolve'
        : 'keeps the saved scroll when Resolve Back removes a card that moved above it',
      async ({ page }) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width: 390, height: 844 });
        const reader = await registerDisposableUser(
          `clm_back_${focused ? 'focus' : 'plain'}_${RUN}`,
          PASSWORD
        );
        const agent = await registerAgentAccount(HOMESERVER, 'helper_back');
        const roomId = await createRoom(HOMESERVER, reader.accessToken, {
          name: 'Resolve Back queue',
          invite: [agent.userId],
        });
        await joinRoom(HOMESERVER, agent.accessToken, roomId);
        const count = 22;
        const ids: string[] = [];
        for (let index = 0; index < count; index += 1) {
          // eslint-disable-next-line no-await-in-loop
          const id = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
            msgtype: 'm.text',
            body: `Resolve Back ticket ${index}`,
          });
          ids.push(id);
        }
        await recordPlays(page);
        await loginWithPassword(page, {
          homeserver: HOMESERVER,
          username: reader.username,
          password: PASSWORD,
        });
        await seedRoomOverviewState({
          page,
          roomId,
          userId: reader.userId,
          viewMode: 'compact',
          filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
        });
        const addressedId = ids[3]!;
        const path = `/home/${encodeURIComponent(roomId)}/`;
        await page.goto(focused ? `${path}${encodeURIComponent(addressedId)}?focusEvent=1` : path);
        const view = page.locator('[data-compact-room-view]');
        await expect(view).toHaveAttribute('data-compact-card-count', String(count), {
          timeout: 60_000,
        });
        const address = view.locator(`[data-thread-root-id="${addressedId}"]`);
        if (focused) await expect(address).toBeInViewport({ ratio: 0.5 });
        const middle = page.locator(CARDS).nth(9);
        const rootId = (await middle.getAttribute('data-thread-root-id'))!;
        const card = view.locator(`[data-thread-root-id="${rootId}"]`);
        await card.scrollIntoViewIfNeeded();
        const saved = await view.evaluate((el) => el.scrollTop);
        expect(saved).toBeGreaterThan(300);
        if (focused) await expect(address).not.toBeInViewport();
        await card.click();
        const banner = page.locator('[data-thread-context-banner]');
        await expect(banner).toBeVisible();
        const reply = 'New activity moves this thread to the top.';
        await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
          msgtype: 'm.text',
          body: reply,
          ...threadRelation(rootId),
        });
        await expect(page.getByText(reply, { exact: true }).first()).toBeVisible();
        await banner.getByRole('button', { name: 'Resolve', exact: true }).click();
        await expect(banner.getByRole('button', { name: 'Resolved', exact: true })).toBeVisible();
        await motionPlays(page, true);
        await page.goBack();
        await expect(page).not.toHaveURL(/threadId=/);
        await expect(view).toHaveAttribute('data-compact-card-count', String(count - 1));
        await expect(card).toHaveCount(0);
        if (focused) {
          await expect(page).toHaveURL(/focusEvent=1/);
          await expect(address).toBeInViewport({ ratio: 0.5 });
          expect((await motionPlays(page)).filter(({ left }) => left)).toEqual([]);
          return;
        }
        const { top, max } = await view.evaluate(async (el) => {
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          );
          return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
        });
        expect(max).toBeGreaterThan(saved + 100); // No browser clamp is needed.
        expect(Math.abs(top - saved)).toBeLessThanOrEqual(1);
        await expect(view).toHaveCSS('overflow-anchor', 'auto');
        expect((await motionPlays(page)).filter(({ left }) => left)).toEqual([]);
      }
    );
  }

  test('yields the Space List fold when an incoming reply reorders live cards', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reader = await registerDisposableUser(`clm_live_return_${RUN}`, PASSWORD);
    const agent = await registerAgentAccount(HOMESERVER, 'helper_live_return');
    const roomId = await createRoom(HOMESERVER, reader.accessToken, {
      name: 'Live queue',
      invite: [agent.userId],
    });
    await joinRoom(HOMESERVER, agent.accessToken, roomId);
    const space = await createRoom(HOMESERVER, reader.accessToken, {
      name: 'Workspace',
      space: true,
    });
    await addRoomToSpace(HOMESERVER, reader.accessToken, space, roomId);
    const roots: string[] = [];
    for (const label of ['C', 'B', 'A', 'X']) {
      const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Card ${label}`,
      });
      await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Initial reply to ${label}`,
        ...threadRelation(root),
      });
      roots.push(root);
    }
    const [c, b, a, x] = roots as [string, string, string, string];
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({
      page,
      roomId: space,
      userId: reader.userId,
      filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
    });
    await page.goto(`/${encodeURIComponent(space)}/threads/`);
    const list = page.locator('[data-space-threads-list]');
    const cards = list.locator('[data-thread-root-id]');
    const order = () =>
      cards.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-thread-root-id')));
    await expect.poll(order).toEqual([x, a, b, c]);
    await list.locator(`[data-thread-root-id="${a}"]`).click();
    const banner = page.locator('[data-thread-context-banner]');
    await banner.getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect(banner.getByRole('button', { name: 'Resolved', exact: true })).toBeVisible();
    await page.goBack();
    const row = (root: string) =>
      list
        .locator('[data-motion-row]')
        .filter({ has: page.locator(`[data-thread-root-id="${root}"]`) });
    await expect(page.locator(DEPARTURE)).toBeAttached();
    const translate = (root: string) => row(root).evaluate((node) => node.style.translate);
    expect(await translate(x)).toBe('');
    expect(await translate(b)).toMatch(/^0px [1-9]/);
    expect(await translate(c)).toMatch(/^0px [1-9]/);

    // Sample the commit that promotes C, not the list after the cue would have expired anyway.
    const promoted = page.evaluate(
      ({ c, departure }) =>
        new Promise<{ cue: boolean; translation: string }>((resolve) => {
          const observer = new MutationObserver(() => {
            const first = document.querySelector<HTMLElement>(
              '[data-space-threads-list] [data-thread-root-id]'
            );
            if (first?.dataset.threadRootId !== c) return;
            observer.disconnect();
            resolve({
              cue: !!document.querySelector(departure),
              translation: first.closest<HTMLElement>('[data-motion-row]')?.style.translate ?? '',
            });
          });
          observer.observe(document.body, { childList: true, subtree: true });
        }),
      { c, departure: DEPARTURE }
    );
    await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'A normal reply promotes C.',
      ...threadRelation(c),
    });
    expect(await promoted).toEqual({ cue: false, translation: '' });
    expect(await order()).toEqual([c, x, b]);
  });

  for (const { width, scope, peek, offscreen } of [
    { width: 1280, scope: 'All Threads', peek: false, offscreen: false },
    { width: 390, scope: 'Space', peek: false, offscreen: true },
    { width: 390, scope: 'All Threads', peek: true, offscreen: false },
  ]) {
    const mode = peek ? 'slide' : width === 390 ? 'phone POP' : 'desktop POP';
    test(`places newly synced standalones before the Resolve Back cue in ${scope} (${mode})`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height: 844 });
      await recordPlays(page);
      const reader = await registerDisposableUser(
        `clm_return_${width}_${Number(peek)}_${RUN}`,
        PASSWORD
      );
      const agent = await registerAgentAccount(HOMESERVER, 'helper_return');
      const roomId = await createRoom(HOMESERVER, reader.accessToken, {
        name: 'Resolve queue',
        invite: [agent.userId],
      });
      const otherId = await createRoom(HOMESERVER, reader.accessToken, {
        name: 'Fresh messages',
        invite: [agent.userId],
      });
      await joinRoom(HOMESERVER, agent.accessToken, roomId);
      await joinRoom(HOMESERVER, agent.accessToken, otherId);
      let overview = '/threads/';
      let scopeKey = 'all-threads';
      if (scope === 'Space') {
        const space = await createRoom(HOMESERVER, reader.accessToken, {
          name: 'Workspace',
          space: true,
        });
        await addRoomToSpace(HOMESERVER, reader.accessToken, space, roomId);
        await addRoomToSpace(HOMESERVER, reader.accessToken, space, otherId);
        overview = `/${encodeURIComponent(space)}/threads/`;
        scopeKey = space;
      }
      const title = 'Resolve this older thread.';
      const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body: title,
      });
      await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Reply to index this thread.',
        ...threadRelation(root),
      });
      await loginWithPassword(page, {
        homeserver: HOMESERVER,
        username: reader.username,
        password: PASSWORD,
      });
      await seedRoomOverviewState({
        page,
        roomId: scopeKey,
        userId: reader.userId,
        filterState: { ...createDefaultThreadFilterState(), resolved: 'exclude' },
      });
      await page.goto(overview);
      const list = page.locator('[data-space-threads-list]');
      const source = list.locator(`[data-thread-root-id="${root}"]`);
      await expect(source).toBeInViewport();
      const saved = await list.evaluate((el) => el.scrollTop);
      await source.click();
      const banner = page.locator('[data-thread-context-banner]');
      await expect(banner).toBeVisible();
      await expect(list).toHaveCount(width === 390 ? 1 : 0);
      // Enough new rows to put the old top card out of view in the phone POP case.
      for (let i = 0; i < (offscreen ? 12 : 0); i += 1)
        await sendRoomMessage(HOMESERVER, agent.accessToken, otherId, {
          msgtype: 'm.text',
          body: `Another message ${i}`,
        });
      const body = 'The latest message has no replies.';
      const synced = page.waitForResponse(
        async (response) =>
          response.url().includes('/sync?') &&
          response.ok() &&
          (await response.text()).includes(body)
      );
      const fresh = await sendRoomMessage(HOMESERVER, agent.accessToken, otherId, {
        msgtype: 'm.text',
        body,
      });
      await synced;
      await banner.getByRole('button', { name: 'Resolve', exact: true }).click();
      await expect(banner.getByRole('button', { name: 'Resolved', exact: true })).toBeVisible();

      // Read painted positions, including translations and the inert departure copy, on the
      // first visible frame. A settling locator assertion would miss the stale captured slot.
      const firstFrame = page.evaluate(
        ({ overview, fresh, root, peek, departureSelector }) => {
          return new Promise<{
            top: number;
            first: string | null;
            cueAboveLatest: boolean;
            belowToolbar: boolean;
            cue: boolean;
          }>((resolve) => {
            const sample = () => {
              const under = document.querySelector(
                '[data-swipe-under-thread] [data-space-threads-list]'
              );
              const view =
                under ??
                (location.pathname === overview &&
                  document.querySelector('[data-space-threads-list]'));
              if (
                view &&
                view.checkVisibility({ opacityProperty: true, visibilityProperty: true })
              ) {
                const { top, bottom } = view.getBoundingClientRect();
                const cards = [...view.querySelectorAll('[data-thread-root-id]')]
                  .map((card) => ({
                    id: card.getAttribute('data-thread-root-id'),
                    rect: card.getBoundingClientRect(),
                  }))
                  .filter(({ rect }) => rect.bottom > top && rect.top < bottom && rect.width > 0)
                  .sort((a, b) => a.rect.top - b.rect.top);
                const latest = cards.find(({ id }) => id === fresh);
                const copy = view.parentElement?.querySelector(departureSelector);
                const cue =
                  copy?.getBoundingClientRect() ?? cards.find(({ id }) => id === root)?.rect;
                if (cards.length || cue) {
                  const toolbar = view.parentElement?.parentElement?.querySelector(
                    '[data-room-thread-overview]'
                  );
                  const toolbarBottom = toolbar?.getBoundingClientRect().bottom;
                  resolve({
                    top: view.scrollTop,
                    first: cards[0]?.id ?? null,
                    cueAboveLatest: !!cue && !!latest && cue.top < latest.rect.bottom - 1,
                    cue: !!cue,
                    belowToolbar:
                      toolbarBottom !== undefined &&
                      !!latest &&
                      latest.rect.top >= toolbarBottom - 1 &&
                      (!cue || cue.top >= toolbarBottom - 1),
                  });
                  return;
                }
              }
              requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
            if (peek)
              document
                .querySelector<HTMLButtonElement>('[data-thread-context-banner] button')
                ?.click();
            else history.back();
          });
        },
        { overview, fresh, root, peek, departureSelector: DEPARTURE }
      );
      expect(await firstFrame).toEqual({
        top: saved,
        first: fresh,
        cueAboveLatest: false,
        cue: !offscreen,
        belowToolbar: true,
      });
      await expect(page).toHaveURL(/\/threads\/?$/);
      await expect(source).toHaveCount(0);
      if (!offscreen)
        await expect
          .poll(
            async () =>
              (await motionPlays(page)).filter(({ left, property }) => left && property === 'check')
                .length
          )
          .toBe(1);
      await expect(page.locator(DEPARTURE)).toHaveCount(0);
      expect(
        (await motionPlays(page)).filter(({ left, property }) => left && property === 'check')
      ).toHaveLength(offscreen ? 0 : 1);
    });
  }
});
