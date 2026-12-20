import { expect, test, type Locator, type Page } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  bounds,
  expectNoCompetingHits,
  expectPageZoom,
  measureHitAreas,
  setInlinePageZoom,
} from '../helpers/hitAreas';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  sendThreadInRoom,
  setAccountData,
  threadRelation,
} from '../helpers/matrix';
import { openThreadsCategory } from '../helpers/threadsCategory';

// Home tabs preserve all DM and agent rows and their actions. Filters and inactive-tab unread
// indicators stay scoped, while the optional Direct Messages rail shortcut still works separately.
// Set HOME_DIRECT_AGENTS_SHOTS=<directory> for Home tab and rail preference screenshots.
const PASSWORD = 'home-direct-agents-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.HOME_DIRECT_AGENTS_SHOTS;

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const homeNav = (page: Page) => page.getByRole('navigation', { name: 'Home', exact: true });
const railNav = (page: Page) => page.getByRole('navigation', { name: 'Main', exact: true });
const roomLink = (scope: Locator, roomId: string) =>
  scope.locator(`a[href*="${encodeURIComponent(roomId)}"], a[href*="${roomId}"]`);

const setDisplayName = async (accessToken: string, userId: string, displayName: string) => {
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/displayname`, {
    method: 'PUT',
    accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });
};

const captureShot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const seedAgentDms = async (name: string) => {
  const [viewer, agent] = await Promise.all([
    registerDisposableUser(`hda_${name}_${RUN}`, PASSWORD),
    registerAgentAccount(HOMESERVER, `${name}_${RUN}`),
  ]);
  await setDisplayName(agent.accessToken, agent.userId, 'Review Agent');
  const createDm = (name: string) =>
    createPrivateRoom(HOMESERVER, viewer.accessToken, {
      name,
      preset: 'trusted_private_chat',
      invite: [agent.userId],
      isDirect: true,
    });
  const [older, newer] = await Promise.all([createDm('Earlier DM'), createDm('Thread reply DM')]);
  await Promise.all([
    joinRoom(HOMESERVER, agent.accessToken, older),
    joinRoom(HOMESERVER, agent.accessToken, newer),
    setAccountData(HOMESERVER, viewer.accessToken, viewer.userId, 'm.direct', {
      [agent.userId]: [older, newer],
    }),
  ]);
  const root = await sendRoomMessage(HOMESERVER, agent.accessToken, newer, {
    msgtype: 'm.text',
    body: 'Review thread root',
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, older, {
    msgtype: 'm.text',
    body: 'A newer message than the other thread root',
  });
  return { viewer, agent, older, newer, root };
};

test('Home opens the same newest agent DM that Direct Messages lists first', async ({ page }) => {
  const { viewer, agent, older, newer, root } = await seedAgentDms('recency');
  const archivePath = (roomId: string) =>
    `/user/${encodeURIComponent(viewer.userId)}/rooms/${encodeURIComponent(roomId)}/account_data/io.mindroom.archived`;
  const isArchived = async (roomId: string) =>
    (
      await matrixFetch<{ archived: boolean }>(HOMESERVER, archivePath(roomId), {
        accessToken: viewer.accessToken,
      })
    ).archived;
  await Promise.all(
    [older, newer].map((roomId) =>
      matrixFetch(HOMESERVER, archivePath(roomId), {
        method: 'PUT',
        accessToken: viewer.accessToken,
        body: JSON.stringify({ archived: false }),
      })
    )
  );

  await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
  const nav = homeNav(page);
  await nav.getByRole('tab', { name: /^Agents(?:,|$)/ }).click();
  const agents = nav.getByTestId('home-agents-section');
  const firstAgentDm = roomLink(agents, older);
  await expect(firstAgentDm).toBeVisible();
  await expect(roomLink(agents, newer)).toHaveCount(0);
  await firstAgentDm.hover();
  await agents.getByRole('button', { name: 'More Options', exact: true }).click();
  const archive = page.getByRole('menuitem', { name: 'Archive Room', exact: true });
  await expect(archive).toBeVisible();

  await sendRoomMessage(HOMESERVER, agent.accessToken, newer, {
    msgtype: 'm.text',
    body: 'The latest real message is a thread reply',
    ...threadRelation(root),
  });
  await sendStateEvent(HOMESERVER, viewer.accessToken, older, 'm.room.topic', '', {
    topic: 'A later topic change is not conversation activity',
  });

  const latestAgentDm = roomLink(agents, newer);
  await expect(latestAgentDm).toBeVisible();
  await expect(roomLink(agents, older)).toHaveCount(0);
  // A menu opened for the earlier DM must not offer actions for its replacement.
  await expect(archive).toHaveCount(0);
  expect(await Promise.all([isArchived(older), isArchived(newer)])).toEqual([false, false]);
  await latestAgentDm.click();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname)).toBe(`/home/${newer}`);
  await captureShot(page, 'agent-dm-by-message');

  await nav.getByRole('tab', { name: /^DMs(?:,|$)/ }).click();
  const dms = nav.getByTestId('home-direct-section');
  await expect(roomLink(dms, older)).toBeVisible();
  await expect(roomLink(dms, newer)).toHaveCount(0);

  await railNav(page).getByRole('button', { name: 'Direct Messages', exact: true }).click();
  const direct = page.getByRole('navigation', { name: 'Direct Messages', exact: true });
  await expect
    .poll(() =>
      direct.getByRole('link').evaluateAll((links) =>
        links.map((link) =>
          decodeURIComponent(link.getAttribute('href') ?? '')
            .split('/')
            .at(-1)
        )
      )
    )
    .toEqual([newer, older]);

  // The replacement room still gets its own menu and can only be archived by a fresh action.
  await railNav(page).getByRole('button', { name: 'Home', exact: true }).click();
  await nav.getByRole('tab', { name: /^Agents(?:,|$)/ }).click();
  await latestAgentDm.hover();
  await agents.getByRole('button', { name: 'More Options', exact: true }).click();
  await archive.click();
  await expect.poll(() => isArchived(newer)).toBe(true);
  expect(await isArchived(older)).toBe(false);
});

for (const [tab, sectionId, roomName] of [
  ['Agents', 'home-agents-section', 'Earlier DM'],
  ['DMs', 'home-direct-section', 'Thread reply DM'],
] as const) {
  test(`Home keeps an Invite draft tied to its original agent DM from ${tab}`, async ({ page }) => {
    const listName = tab.toLowerCase();
    const [{ viewer, agent, older, newer, root }, invitee] = await Promise.all([
      seedAgentDms(`invite_${listName}`),
      registerDisposableUser(`hda_invitee_${listName}_${RUN}`, PASSWORD),
    ]);
    await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
    const [originalRoom, replacement] = tab === 'Agents' ? [older, newer] : [newer, older];
    await homeNav(page)
      .getByRole('tab', { name: new RegExp(`^${tab}(?:,|$)`) })
      .click();
    const section = page.getByTestId(sectionId);
    await roomLink(section, originalRoom).hover();
    await section.getByRole('button', { name: 'More Options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Invite', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: new RegExp(`^Invite to .*${roomName}`) });
    await dialog.getByRole('button', { name: '+ Add invite note', exact: true }).click();
    const note = dialog.getByPlaceholder('Add a note to your invite...');
    const draft = 'Please join this conversation.';
    await note.fill(draft);

    await sendRoomMessage(HOMESERVER, agent.accessToken, newer, {
      msgtype: 'm.text',
      body: 'A thread reply makes this the primary DM',
      ...threadRelation(root),
    });
    await expect(roomLink(section, replacement)).toHaveCount(1);
    await expect(roomLink(section, originalRoom)).toHaveCount(0);
    await expect(note).toHaveValue(draft);

    const search = dialog.getByRole('searchbox');
    await search.fill(invitee.userId);
    await search.press('Enter');
    const invitationIn = async (roomId: string) => {
      const { chunk } = await matrixFetch<{
        chunk: { state_key: string; content: { membership: string; reason?: string } }[];
      }>(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/members?membership=invite`, {
        accessToken: viewer.accessToken,
      });
      return chunk.find((event) => event.state_key === invitee.userId)?.content;
    };
    await expect
      .poll(() => invitationIn(originalRoom))
      .toMatchObject({ membership: 'invite', reason: draft });
    expect(await invitationIn(replacement)).toBeUndefined();
  });
}

test('browses and filters Home lists without losing conversations or Direct Messages rail preferences', async ({
  page,
}) => {
  test.setTimeout(240_000);

  // Register invented personas and 7 invented agents.
  const agentSpecs = [
    { slug: 'dev', name: 'DevAgent', role: 'Builds features' },
    { slug: 'researcher', name: 'Researcher', role: 'Answers research questions' },
    { slug: 'reviewer', name: 'Reviewer', role: 'Reviews pull requests' },
    { slug: 'planner', name: 'Planner', role: 'Plans project milestones' },
    { slug: 'triage', name: 'TriageBot', role: 'Triages incoming issues' },
    { slug: 'docs', name: 'DocsHelper', role: 'Maintains documentation' },
    { slug: 'release', name: 'ReleaseBot', role: 'Coordinates releases' },
  ] as const;

  const [viewer, liam, sora, ...agents] = await Promise.all([
    registerDisposableUser(`hda_maya_${RUN}`, PASSWORD),
    registerDisposableUser(`hda_liam_${RUN}`, PASSWORD),
    registerDisposableUser(`hda_sora_${RUN}`, PASSWORD),
    ...agentSpecs.map((spec) => registerAgentAccount(HOMESERVER, `${spec.slug}_${RUN}`)),
  ]);
  const devAgent = agents[0]!;

  await Promise.all([
    setDisplayName(viewer.accessToken, viewer.userId, 'Maya Patel'),
    setDisplayName(liam.accessToken, liam.userId, "Liam O'Connor"),
    setDisplayName(sora.accessToken, sora.userId, 'Sora Takahashi'),
    ...agents.map((agent, index) =>
      setDisplayName(agent.accessToken, agent.userId, agentSpecs[index]!.name)
    ),
  ]);

  // Create unspaced room, two spaces + rooms, 1:1 human DM, group DM, self-DM, and 1:1 agent DM.
  const createDm = (invite?: string[], name?: string) =>
    createPrivateRoom(HOMESERVER, viewer.accessToken, {
      preset: 'trusted_private_chat',
      invite,
      name,
      isDirect: true,
    });
  const general = await createPrivateRoom(HOMESERVER, viewer.accessToken, {
    name: 'general',
    // Invitees get the creator's power, so the agents may publish their io.mindroom.server state.
    preset: 'trusted_private_chat',
    invite: agents.map((agent) => agent.userId),
  });
  const [engineering, designReview, product, roadmap] = await Promise.all([
    createPrivateSpace(HOMESERVER, viewer.accessToken, { name: 'Engineering' }),
    createPrivateRoom(HOMESERVER, viewer.accessToken, { name: 'design-review' }),
    createPrivateSpace(HOMESERVER, viewer.accessToken, { name: 'Product' }),
    createPrivateRoom(HOMESERVER, viewer.accessToken, { name: 'roadmap' }),
  ]);
  await Promise.all([
    addRoomToSpace(HOMESERVER, viewer.accessToken, engineering, designReview),
    addRoomToSpace(HOMESERVER, viewer.accessToken, product, roadmap),
  ]);

  const liamDm = await createDm([liam.userId]);
  const groupDm = await createDm([liam.userId, sora.userId]);
  const selfDm = await createDm(undefined, 'Maya Patel');
  const devDm = await createDm([devAgent.userId]);
  const fillerDms = await Promise.all(
    Array.from({ length: 18 }, (_, index) => createDm(undefined, `Filler DM ${index}`))
  );

  await Promise.all([
    ...agents.map((agent) => joinRoom(HOMESERVER, agent.accessToken, general)),
    joinRoom(HOMESERVER, liam.accessToken, liamDm),
    joinRoom(HOMESERVER, liam.accessToken, groupDm),
    joinRoom(HOMESERVER, sora.accessToken, groupDm),
    joinRoom(HOMESERVER, devAgent.accessToken, devDm),
  ]);

  await Promise.all(
    agents.map((agent, index) =>
      sendStateEvent(HOMESERVER, agent.accessToken, general, 'io.mindroom.server', agent.userId, {
        role: agentSpecs[index]!.role,
      })
    )
  );

  await setAccountData(HOMESERVER, viewer.accessToken, viewer.userId, 'm.direct', {
    [liam.userId]: [liamDm, groupDm],
    [sora.userId]: [groupDm],
    [viewer.userId]: [selfDm, ...fillerDms],
    [devAgent.userId]: [devDm],
  });

  // Seed unread messages in Liam's 1:1 DM and DevAgent's DM.
  await sendRoomMessage(HOMESERVER, liam.accessToken, liamDm, {
    msgtype: 'm.text',
    body: 'Ready for the walkthrough whenever you are.',
  });
  await sendRoomMessage(HOMESERVER, devAgent.accessToken, devDm, {
    msgtype: 'm.text',
    body: 'Checks are green on the sidebar branch.',
  });

  await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });

  const nav = homeNav(page);
  const roomsSection = nav.getByTestId('room-nav-category');
  const dmSection = nav.getByTestId('home-direct-section');
  const agentsSection = nav.getByTestId('home-agents-section');

  await expect(roomsSection).toBeVisible({ timeout: 30_000 });
  const tab = (label: string) => nav.getByRole('tab', { name: new RegExp(`^${label}(?:,|$)`) });
  await expect(dmSection).toHaveCount(0);
  await expect(agentsSection).toHaveCount(0);

  // Populated Home keeps Search, room actions and spaces in the Rooms tab.
  await expect(nav.locator('[data-home-room-action="create"]')).toHaveCount(0);
  await expect(nav.locator('[data-home-room-action="join"]')).toHaveCount(0);
  const addRoomsBtn = nav.locator('[data-home-room-action="add"]');
  await expect(addRoomsBtn).toBeVisible();

  await addRoomsBtn.click();
  await expect(page.locator('[data-home-room-action="create"]')).toBeVisible();
  await expect(page.locator('[data-home-room-action="join"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-home-room-action="create"]')).toHaveCount(0);
  await expect(addRoomsBtn).toBeFocused();

  await expect(nav.locator(`button[data-category-id="home|space|${engineering}"]`)).toBeVisible();
  await expect(nav.locator(`button[data-category-id="home|space|${product}"]`)).toBeVisible();
  await tab('Rooms').press('ArrowRight');
  await expect(tab('DMs')).toBeFocused();
  await expect(tab('DMs')).toHaveAttribute('aria-selected', 'true');
  // Verify Direct messages chrome: 1:1 human DM, group DM count badge (3), and self-DM "you" tag.
  const liamRow = roomLink(dmSection, liamDm);
  const groupRow = roomLink(dmSection, groupDm);
  const selfRow = roomLink(dmSection, selfDm);
  await expect(liamRow).toBeVisible({ timeout: 30_000 });
  await expect(groupRow.locator('[data-direct-group-count="3"]')).toBeVisible();
  await expect(selfRow.locator('[data-self-dm-tag="true"]')).toHaveText('you');

  // Verify local draft pencil appears on the group DM row after typing an unsent draft and leaving.
  await groupRow.click();
  const composer = page.locator('[data-room-footer="true"] [contenteditable="true"]').last();
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.click();
  await page.keyboard.type('Draft note for design sync');
  await tab('Rooms').click();
  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).pathname))
    .toBe(`/home/${groupDm}`);
  await roomLink(nav, general).click();
  await tab('DMs').click();
  await page.mouse.move(0, 0);
  await expect(groupRow.locator('[data-draft-indicator="true"]')).toBeVisible({
    timeout: 15_000,
  });

  const dmFilter = nav.getByRole('textbox', { name: 'Filter direct messages' });
  await dmFilter.fill('Liam');
  await expect(liamRow).toBeVisible();
  await expect(selfRow).toHaveCount(0);
  await tab('Agents').click();
  const devRow = roomLink(agentsSection, devDm);
  await expect(devRow).toContainText('DevAgent');
  await expect(agentsSection.getByText('TriageBot', { exact: true })).toBeVisible();
  await captureShot(page, 'home-expanded');
  const agentFilter = nav.getByRole('textbox', { name: 'Filter agents' });
  await agentFilter.fill('releasebot');
  await expect(agentsSection.getByText('ReleaseBot', { exact: true })).toBeVisible();
  await expect(devRow).toHaveCount(0);
  const roomUrl = page.url();
  await railNav(page).getByRole('button', { name: 'Collapse navigation panel' }).click();
  await expect(nav).toHaveCount(0);
  await railNav(page).getByRole('button', { name: 'Expand navigation panel' }).click();
  await expect(page).toHaveURL(roomUrl);
  await expect(tab('Agents')).toHaveAttribute('aria-selected', 'true');
  await expect(agentFilter).toHaveValue('releasebot');
  await tab('DMs').click();
  await expect(dmFilter).toHaveValue('Liam');
  await tab('Agents').click();
  await expect(agentFilter).toHaveValue('releasebot');
  await agentFilter.fill('this agent does not exist');
  await expect(agentsSection.getByText('No results')).toBeVisible();
  await agentFilter.press('Escape');
  await expect(agentFilter).toHaveValue('');

  await devRow.click();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname)).toBe(`/home/${devDm}`);
  await expect(nav).toBeVisible();
  await expect(devRow.locator('xpath=..')).toHaveAttribute('data-selected', 'true');

  // While browsing Rooms the inactive people tabs retain their unread roll-up.
  await tab('Rooms').click();
  await roomLink(nav, general).click();
  await sendRoomMessage(HOMESERVER, devAgent.accessToken, devDm, {
    msgtype: 'm.text',
    body: 'Follow-up ready in Agents.',
  });
  await expect(tab('DMs')).toHaveAccessibleName('DMs, unread messages');
  await expect(tab('Agents')).toHaveAccessibleName('Agents, unread messages');
  await captureShot(page, 'home-collapsed');

  // Opening an agent from the real palette reveals its row even outside the Agents filter.
  await tab('Agents').click();
  await agentFilter.fill('releasebot');
  await tab('Rooms').click();
  await nav.getByRole('button', { name: 'Find anything' }).click();
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox', { name: 'Command palette' }).fill('DevAgent');
  await palette.locator(`[role="option"][data-item-id="user:${devAgent.userId}"]`).click();
  await expect(tab('Agents')).toHaveAttribute('aria-selected', 'true');
  await expect(agentFilter).toHaveValue('');
  await expect(devRow.locator('xpath=..')).toHaveAttribute('data-selected', 'true');
  await tab('Rooms').click();

  // 3. Turning off Direct Messages in Settings -> Sidebar hides the rail tab, adds it to Home's
  //    options menu, and rolls DM unread onto Home's rail badge.
  const railDirectBtn = railNav(page).getByRole('button', {
    name: 'Direct Messages',
    exact: true,
  });
  const railHomeBtn = railNav(page).getByRole('button', { name: 'Home', exact: true });
  await expect(railDirectBtn).toBeVisible();

  await chooseFromAccountMenu(page, 'Settings');
  await page.getByRole('button', { name: 'Sidebar', exact: true }).click();
  const directSwitch = page.getByRole('switch', {
    name: 'Show Direct Messages in the sidebar',
  });
  await expect(directSwitch).toHaveAttribute('aria-checked', 'true');
  await directSwitch.click();
  await expect(directSwitch).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');

  await expect(railDirectBtn).toHaveCount(0);
  // Home rail item now carries the rolled-up unread badge from Liam's and DevAgent's DMs.
  const homeRailItem = railHomeBtn.locator('xpath=ancestor::div[1]');
  await expect(homeRailItem).toContainText(/[1-9]/);

  // Direct Messages remains reachable from Home's options menu.
  await nav.getByRole('button', { name: 'Home Options', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Direct Messages', exact: true })).toBeVisible();
  await captureShot(page, 'settings-rail-off');
  await page.keyboard.press('Escape');

  // On a phone, Escape clears the focused filter before it dismisses the drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/home/');
  await tab('DMs').click();
  await dmFilter.fill('Liam');
  await dmFilter.press('Escape');
  await expect(dmFilter).toHaveValue('');
  await expect(dmFilter).toBeFocused();
  await expect(selfRow).toBeVisible();
  await dmFilter.press('Escape');
  await expect(nav).toBeHidden();

  // Hiding the drawer over a room is not navigation: keep both queries and the active tab.
  await page.goto(roomUrl);
  const drawerToggle = page.getByRole('button', { name: 'Navigation', exact: true });
  await expect(drawerToggle).toHaveAttribute('aria-expanded', 'false');
  await drawerToggle.click();
  await tab('DMs').click();
  await dmFilter.fill('Liam');
  await tab('Agents').click();
  await agentFilter.fill('releasebot');
  await drawerToggle.click();
  await expect(nav).toHaveCount(0);
  await drawerToggle.click();
  await expect(page).toHaveURL(roomUrl);
  await expect(tab('Agents')).toHaveAttribute('aria-selected', 'true');
  await expect(agentFilter).toHaveValue('releasebot');
  await tab('DMs').click();
  await expect(dmFilter).toHaveValue('Liam');

  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      sendThreadInRoom(HOMESERVER, viewer.accessToken, general, {
        rootBody: `Live dock fixture ${i}`,
        replyBody: 'Fill the Live dock while revealing People.',
      })
    )
  );
  await page.setViewportSize({ width: 1280, height: 440 });
  await page.goto('/home/');
  await openThreadsCategory(page);
  await expect
    .poll(() =>
      nav.getByTestId('thread-nav-list').evaluate((el) => el.scrollHeight > el.clientHeight)
    )
    .toBe(true);
  for (const [label, target, userId, name] of [
    ['DMs', liamRow, liam.userId, 'Liam'],
    ['Agents', devRow, devAgent.userId, 'DevAgent'],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    await test.step(`palette reveals ${label} below the sticky filter`, async () => {
      await tab(label).click();
      expect(
        await target.evaluate((link) => {
          const view = link.closest<HTMLElement>('[data-y-scrollbar-width]')!;
          view.scrollTop = view.scrollHeight;
          return (
            link.getBoundingClientRect().bottom <=
            view.firstElementChild!.getBoundingClientRect().bottom
          );
        })
      ).toBe(true);
      await tab('Rooms').click();
      await nav.getByRole('button', { name: 'Find anything' }).click();
      await palette.getByRole('combobox', { name: 'Command palette' }).fill(name);
      await palette.locator(`[role="option"][data-item-id="user:${userId}"]`).click();
      await expect(palette).toBeHidden();
      await expect(target).toHaveAttribute('aria-current', 'page');
      const shown = await target.evaluate((link) => {
        const frame = link.closest<HTMLElement>('[data-y-scrollbar-width]')!;
        const chrome = frame.firstElementChild!;
        const bounds = link.getBoundingClientRect();
        const hit = document.elementFromPoint(
          bounds.x + bounds.width / 2,
          bounds.y + bounds.height / 2
        );
        return {
          rowTop: bounds.top,
          rowBottom: bounds.bottom,
          chromeBottom: chrome.getBoundingClientRect().bottom,
          panel: frame.clientHeight,
          offset: frame.scrollTop,
          hit: link.contains(hit),
        };
      });
      expect(shown.rowTop, JSON.stringify(shown)).toBeGreaterThanOrEqual(shown.chromeBottom - 1);
      expect(shown.hit, JSON.stringify(shown)).toBe(true);
    });
  }
});

test.describe('phone Home', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });

  test('full-width Home rows stay compact on touch', async ({ page }) => {
    const [viewer, peer, agent, unstarted] = await Promise.all([
      registerDisposableUser(`hda_phone_${RUN}`, PASSWORD),
      registerDisposableUser(`hda_phone_peer_${RUN}`, PASSWORD),
      registerAgentAccount(HOMESERVER, `phone_dm_${RUN}`),
      registerAgentAccount(HOMESERVER, `phone_unstarted_${RUN}`),
    ]);
    const createChat = (name: string, userId: string, isDirect = true) =>
      createPrivateRoom(HOMESERVER, viewer.accessToken, {
        name,
        preset: 'trusted_private_chat',
        invite: [userId],
        isDirect,
      });
    const [humanDm, agentDm, shared] = await Promise.all([
      createChat('Peer DM', peer.userId),
      createChat('Agent DM', agent.userId),
      createChat('Project room', unstarted.userId, false),
    ]);
    await Promise.all([
      joinRoom(HOMESERVER, peer.accessToken, humanDm),
      joinRoom(HOMESERVER, agent.accessToken, agentDm),
      joinRoom(HOMESERVER, unstarted.accessToken, shared),
      setAccountData(HOMESERVER, viewer.accessToken, viewer.userId, 'm.direct', {
        [peer.userId]: [humanDm],
        [agent.userId]: [agentDm],
      }),
    ]);
    await Promise.all([
      sendRoomMessage(HOMESERVER, peer.accessToken, humanDm, {
        msgtype: 'm.text',
        body: 'Hello from the project.',
      }),
      sendRoomMessage(HOMESERVER, agent.accessToken, agentDm, {
        msgtype: 'm.text',
        body: 'The project notes are ready.',
      }),
      sendStateEvent(
        HOMESERVER,
        unstarted.accessToken,
        shared,
        'io.mindroom.server',
        unstarted.userId,
        { role: 'Answers project questions' }
      ),
      sendRoomMessage(HOMESERVER, unstarted.accessToken, shared, {
        msgtype: 'm.text',
        body: 'I can answer project questions here.',
      }),
    ]);

    await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
    await page.goto('/home/');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const nav = homeNav(page);
    const checkRows = async (...rows: Locator[]) => {
      await Promise.all(
        rows.map(async (row) => {
          await expect(row).toBeInViewport({ ratio: 0.9 });
          const { height, width } = await bounds(row);
          expect.soft(height, `${row}: compact row`).toBeCloseTo(36, 0);
          expect.soft(width, `${row}: inline reach`).toBeGreaterThanOrEqual(44);
          await expectNoCompetingHits(row);
        })
      );
    };
    const allThreads = nav.getByRole('link', { name: 'All threads', exact: true });
    const options = nav.getByRole('button', { name: 'Home Options', exact: true });
    const zoomHome = async (zoom: number) => {
      await setInlinePageZoom(page, zoom);
      await expectPageZoom(page, zoom);
      const expectedHeight = Math.max(24, (36 * zoom) / 100);
      await expect
        .poll(async () => (await bounds(allThreads)).height)
        .toBeCloseTo(expectedHeight, 0);
    };
    await checkRows(allThreads);
    const defaultHits = await measureHitAreas(page, options.or(allThreads));
    expect(defaultHits).toEqual({ checked: 2, misses: [] });
    for (const zoom of [100, 90, 50]) {
      // eslint-disable-next-line no-await-in-loop
      await test.step(`Home shortcut hit boundaries at ${zoom}% Page Zoom`, async () => {
        await zoomHome(zoom);
        const optionsHit = await options.evaluate((button) => {
          const { insetBlockStart, insetBlockEnd } = getComputedStyle(button, '::after');
          const { height, bottom } = button.getBoundingClientRect();
          return {
            height: height - parseFloat(insetBlockStart) - parseFloat(insetBlockEnd),
            bottom: bottom - parseFloat(insetBlockEnd),
          };
        });
        const threadsHitTop = await allThreads.evaluate(
          (link) =>
            link.getBoundingClientRect().top +
            parseFloat(getComputedStyle(link, '::after').insetBlockStart)
        );
        expect.soft(optionsHit.height).toBeGreaterThanOrEqual(zoom === 100 ? 44 : 24);
        expect.soft(optionsHit.bottom).toBeLessThanOrEqual(threadsHitTop + 0.1);
        await expectNoCompetingHits(allThreads);
      });
    }
    await zoomHome(100);
    await nav.getByRole('tab', { name: /^DMs(?:,|$)/ }).tap();
    await checkRows(
      roomLink(nav.getByTestId('home-direct-section'), humanDm),
      nav.getByRole('link', { name: 'New direct message', exact: true })
    );
    await nav.getByRole('tab', { name: /^Agents(?:,|$)/ }).tap();
    const agents = nav.getByTestId('home-agents-section');
    // The shared room's agent can appear before its display name has hydrated.
    await checkRows(
      roomLink(agents, agentDm),
      agents.locator(`button[data-home-agent-id="${unstarted.userId}"]`)
    );
  });
});
