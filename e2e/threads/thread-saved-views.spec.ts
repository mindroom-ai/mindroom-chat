import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
  sendThreadInRoom,
  setAccountData,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  openFilterFacet,
  saveCurrentThreadFilter,
  threadOverview,
} from '../helpers/threadOverview';

const SCOPE_ONLY = 'Design System only';
const MIXED = 'Stencil review';
const SAVED = 'Garden follow-up';
const RENAMED = 'Weekly Triage';

const openSavedViewsRoom = async (page: Page) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const user = await registerDisposableUser(`sv_${randomUUID().slice(0, 8)}`, 'e2e-saved-views');
  const agent = await registerAgentAccount(HOMESERVER, 'gardener');
  const read = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'Garden Club',
    invite: [agent.userId],
    rootBody: 'Cut a stencil',
    replyBody: 'Use thick paper.',
  });
  await joinRoom(HOMESERVER, agent.accessToken, read.roomId);
  const unread = await sendThreadInRoom(HOMESERVER, agent.accessToken, read.roomId, {
    rootBody: 'Plans for the seed swap',
    replyBody: 'The seed packets have arrived.',
  });
  const otherRoom = await createPrivateRoom(HOMESERVER, user.accessToken, {
    name: 'Design System',
  });
  const scoped = {
    v: 2,
    resolved: 'exclude',
    snoozed: 'exclude',
    scope: { include: [`room:${otherRoom}`] },
    dm: 'include',
  };
  const stamp = Date.now();
  const entry = { created_at: stamp, updated_at: stamp };
  await setAccountData(
    HOMESERVER,
    user.accessToken,
    user.userId,
    'io.mindroom.client.saved_thread_views',
    {
      version: 1,
      views: {
        scope: { ...entry, name: SCOPE_ONLY, state: scoped },
        mixed: { ...entry, name: MIXED, state: { ...scoped, freeText: 'stencil' } },
      },
    }
  );

  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await page.goto(`/home/${encodeURIComponent(read.roomId)}/`);
  const compact = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(compact, 2, { timeout: 60_000 });
  return { compact, read, unread, overview: threadOverview(page) };
};

const expectFormHeights = (input: Locator, ...heights: number[]) =>
  expect
    .poll(() =>
      input.evaluate((el) => {
        const buttons = el.closest('form')!.querySelectorAll('button');
        return [el.parentElement!, ...buttons].map(
          (control) => control.getBoundingClientRect().height
        );
      })
    )
    .toEqual(heights);

const expectIsolatedTouchTarget = async (button: Locator) => {
  await button.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      button.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        // Probe 1px inside a 44px target so rounding at a shared row edge does not count as overlap.
        const offsets = [
          [-21, 0],
          [21, 0],
          [0, -21],
          [0, 21],
        ] as const;
        return offsets.map(([dx, dy]) => {
          const hits = document.elementsFromPoint(x + width / 2 + dx, y + height / 2 + dy);
          return (
            el.contains(hits[0] ?? null) &&
            hits.filter((hit) => hit.matches('form button')).length === 1
          );
        });
      })
    )
    .toEqual([true, true, true, true]);
};

test('Compact saved views support room presets and strip cross-room filters', async ({ page }) => {
  test.setTimeout(120_000);
  const { compact, read, unread, overview } = await openSavedViewsRoom(page);
  const readCard = compact.locator(`[data-thread-root-id="${read.rootId}"]`);
  const unreadCard = compact.locator(`[data-thread-root-id="${unread.rootId}"]`);
  const saved = await openFilterFacet(overview, 'Saved');
  const chips = saved.locator('[data-active-filter-chips]');
  const trigger = overview.locator('[data-filters-button]');
  const button = (name: string) =>
    saved.getByRole('tabpanel').getByRole('button', { name, exact: true });
  const chip = (name: string) => chips.getByRole('button', { name, exact: true });

  await button('Unread').click();
  await expect(unreadCard).toBeVisible();
  await expect(readCard).toHaveCount(0);
  await openFilterFacet(overview, 'Saved');
  await expect(button('Unread')).toHaveAttribute('aria-pressed', 'true');
  await closeFilterPopover(overview);

  await saveCurrentThreadFilter(overview, SAVED);
  await expectFormHeights(saved.getByRole('textbox', { name: 'View name', exact: true }), 34, 34);
  await expect(chip(SAVED)).toBeVisible();
  await expect(trigger).toHaveAccessibleName(`Filters ${SAVED}`);
  await button(`Rename ${SAVED}`).click();
  const name = saved.getByRole('textbox', { name: `Rename ${SAVED}`, exact: true });
  await expectFormHeights(name, 34, 34, 34);
  await name.fill(RENAMED);
  await name.press('Enter');
  await expect(trigger).toHaveAccessibleName(`Filters ${RENAMED}`);
  await button(`Delete ${RENAMED}`).click();
  await expect(saved).toBeVisible();
  await expect(chip('Remove filter: Unread only')).toBeVisible();
  await button('Everything').click();
  await expectCompactCardCount(compact, 2);

  await openFilterFacet(overview, 'Saved');
  await expect(button('Everything')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(MIXED)).toBeVisible();
  await expect(button(SCOPE_ONLY)).toHaveCount(0);
  await button(MIXED).click();
  await expect(readCard).toBeVisible();
  await expect(unreadCard).toHaveCount(0);
  await expect(trigger).toHaveAccessibleName(`Filters ${MIXED}`);
  await overview.locator('[data-filters-clear]').click();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAccessibleName('Filters');
  await expectCompactCardCount(compact, 2);
  await openFilterFacet(overview, 'Saved');
  await button(MIXED).click();
  await trigger.click();
  await chip(MIXED).click();
  await button(`Delete ${MIXED}`).click();
  const removals = chips.getByRole('button', { name: /^Remove filter:/ });
  await expect(removals).toHaveCount(1);
  await expect(removals).toHaveAccessibleName('Remove filter: Search: stencil');
  await expect(trigger).toHaveAccessibleName('Filters');
  await expect(overview.locator('[data-filters-clear]')).toHaveCount(0);
});

test.describe('phone Saved views', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('Save and rename forms keep their controls aligned and touchable', async ({ page }) => {
    test.setTimeout(120_000);
    const { overview } = await openSavedViewsRoom(page);
    const saved = await openFilterFacet(overview, 'Saved');
    const panel = saved.getByRole('tabpanel');
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    await button('Unread').tap();
    await openFilterFacet(overview, 'Saved');

    const viewName = panel.getByRole('textbox', { name: 'View name', exact: true });
    const save = button('Save');
    await viewName.fill(SAVED);
    await expectFormHeights(viewName, 36, 36);
    await expectIsolatedTouchTarget(save);
    const { x, y, width, height } = (await save.boundingBox())!;
    await page.touchscreen.tap(x + width / 2, y + height + 3);
    await expect(button(SAVED)).toBeVisible();

    const renameButton = button(`Rename ${MIXED}`);
    await expectIsolatedTouchTarget(renameButton);
    await expectIsolatedTouchTarget(button(`Delete ${MIXED}`));
    await renameButton.tap();
    const rename = panel.getByRole('textbox', { name: `Rename ${MIXED}`, exact: true });
    await expect(rename).toBeFocused();
    await expectFormHeights(rename, 44, 44, 44);
    await expectIsolatedTouchTarget(button('Cancel'));
  });
});
