import { expect, test, type Page } from '@playwright/test';
import {
  buildLoginPath,
  getHomeserver,
  getPrimaryCredentials,
  hasPrimaryCredentials,
} from '../env';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import {
  createDefaultThreadFilterState,
  createThreadFixture,
  loginToMatrix,
  seedRoomOverviewState,
  setAccountData,
} from '../helpers/matrix';
import { roomViewSwitch } from '../helpers/roomViewSwitch';

type ViewMode = 'compact' | 'threaded' | 'classic';
type SortMode = {
  sortBy: 'natural' | 'lastReply';
  sortDirection: 'asc' | 'desc';
};

const loginUntilRoomIsVisible = async (
  page: Page,
  homeserver: string,
  username: string,
  password: string,
  roomName: string
) => {
  await page.goto(buildLoginPath(homeserver, false));
  await page.locator('input[name="usernameInput"]').fill(username);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.getByRole('link', { name: roomName }).first()).toBeVisible({
    timeout: 30_000,
  });
};

test.describe('live room view-mode thread-list load ownership', () => {
  test.skip(!hasPrimaryCredentials(), 'E2E_USERNAME / E2E_PASSWORD not set');

  test('does not multiply SDK thread-list initialization while view and sort modes change', async ({
    page,
  }) => {
    test.slow();

    const diagnostics = attachBrowserDiagnostics(page);
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const { accessToken, userId } = await loginToMatrix(homeserver, username, password);
    await setAccountData(homeserver, accessToken, userId, 'io.mindroom.settings', {});
    const stamp = Date.now();
    const roomName = `View mode load ownership ${stamp}`;
    const fixture = await createThreadFixture(homeserver, accessToken, {
      name: roomName,
      topic: 'Live fixture for thread-list load ownership across room view changes.',
      rootBody: `View mode load root ${stamp}`,
      replyBody: `View mode load reply ${stamp}`,
      txnPrefix: 'view-mode-load-ownership',
    });

    let releaseThreadRequests: (() => void) | undefined;
    const threadRequestsReleased = new Promise<void>((resolve) => {
      releaseThreadRequests = resolve;
    });
    const threadRequests: Array<{ include: string | null; from: string | null }> = [];
    const firstAll = [{ include: 'all', from: null }];
    await page.route(
      (url) => decodeURIComponent(url.pathname).endsWith(`/rooms/${fixture.roomId}/threads`),
      async (route) => {
        const { searchParams } = new URL(route.request().url());
        threadRequests.push({
          include: searchParams.get('include'),
          from: searchParams.get('from'),
        });
        await threadRequestsReleased;
        await route.continue();
      }
    );

    await loginUntilRoomIsVisible(page, homeserver, username, password, roomName);
    const naturalSort: SortMode = { sortBy: 'natural', sortDirection: 'desc' };
    const newestSort: SortMode = { sortBy: 'lastReply', sortDirection: 'desc' };
    const oldestSort: SortMode = { sortBy: 'lastReply', sortDirection: 'asc' };
    const setViewAndSort = async (viewMode: ViewMode, sortMode: SortMode) => {
      await seedRoomOverviewState({
        page,
        roomId: fixture.roomId,
        userId,
        viewMode,
        filterState: {
          ...createDefaultThreadFilterState(),
          ...sortMode,
        },
      });
    };

    await setViewAndSort('threaded', naturalSort);
    await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
    await expect(roomViewSwitch(page)).toBeVisible({
      timeout: 30_000,
    });

    try {
      await setViewAndSort('compact', newestSort);
      await expect.poll(() => threadRequests, { timeout: 30_000 }).toEqual(firstAll);

      // This fixture has no agent. Threads is always chronological; seeded sort targets Compact.
      const transitions: Array<[ViewMode, SortMode]> = [
        ['threaded', naturalSort],
        ['compact', naturalSort],
        ['classic', newestSort],
        ['compact', oldestSort],
        ['threaded', naturalSort],
        ['compact', newestSort],
      ];
      for (const [viewMode, sortMode] of transitions) {
        await setViewAndSort(viewMode, sortMode);
        await expect(roomViewSwitch(page)).toHaveAttribute(
          'aria-pressed',
          viewMode === 'compact' ? 'true' : 'false'
        );
      }

      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          })
      );
      await page.evaluate(async () => {
        await fetch(`/runtime-config.js?view-mode-effect-barrier=${Date.now()}`, {
          cache: 'no-store',
        });
      });
      expect(threadRequests).toEqual(firstAll);
    } finally {
      releaseThreadRequests?.();
    }

    await expect(page.locator('[data-compact-room-view="true"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Unexpected Application Error!')).toHaveCount(0);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'view-mode-thread-list-load-ownership');
  });
});
