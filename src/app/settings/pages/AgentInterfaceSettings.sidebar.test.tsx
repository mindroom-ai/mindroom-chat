// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  within,
} from '@testing-library/react';
import { atom, createStore, Provider, useAtomValue } from 'jotai';
import { use } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../../config/useClientConfig';
import type { AccountSettingsPatch } from '../../matrix/hooks/useAccountSettings';
import type { PluginRailTabState } from '../../plugins/railTabs';
import { DEFAULT_MINDROOM_ACCOUNT_SETTINGS } from '../../preferences/accountSettings';
import { translateFromEn } from '../../../test/utils/i18n';
import { revealSetting } from '../revealSetting';
import { searchSettings } from '../settingsSearchIndex';
import { AgentInterfaceSettings } from './AgentInterfaceSettings';

const reviewsState = atom<PluginRailTabState & { failure?: Error | Promise<void> }>({
  visible: true,
});
function useReviewsState() {
  const { failure, ...state } = useAtomValue(reviewsState);
  if (failure instanceof Error) throw failure;
  if (failure) use(failure);
  return state;
}
const reportBoundaryError = vi.hoisted(() => vi.fn());
vi.mock('../../bug-reports/error-reporting/errorReporting', () => ({ reportBoundaryError }));

const state = vi.hoisted(() => ({
  config: {},
  localMindroom: true,
  showPluginTabs: false,
  shownPluginRailTabs: [] as readonly string[],
  write: vi.fn<(patch: AccountSettingsPatch) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('../../config/useClientConfig', () => ({
  useClientConfig: () => state.config,
  useOptionalClientConfig: () => ({ plugins: { example: { enabled: state.showPluginTabs } } }),
}));
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example',
      version: '1.0.0',
      plugin: {
        railTabs: [
          {
            id: 'reviews',
            label: 'Reviews',
            description: 'Review requests',
            icon: () => null,
            useState: useReviewsState,
          },
          { id: 'builds', label: 'Builds', icon: () => null },
        ],
      },
    },
  ],
}));
vi.mock('../../local-mindroom/useShowLocalMindroom', () => ({
  useShowLocalMindroom: () => state.localMindroom,
}));
const accountSettings = () => ({
  ...DEFAULT_MINDROOM_ACCOUNT_SETTINGS,
  showThreadsInSidebar: true,
  showCreateSpaceInSidebar: true,
  showSearchInSidebar: false,
  shownPluginRailTabs: state.shownPluginRailTabs,
});

vi.mock('../../matrix/hooks/useAccountSettings', () => ({
  useAccountSettings: () => accountSettings(),
  useSetAccountSettings: () => state.write,
}));
vi.mock('../../shortcuts/paletteShortcut', () => ({
  getCommandPaletteShortcutLabel: () => 'Ctrl + K',
}));
vi.mock('../../shortcuts/shortcuts', () => ({
  formatShortcut: () => 'Ctrl+/',
}));
vi.mock('react-i18next', async (original) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn, i18n: { exists: () => false } }),
  };
});
const render = (config: ClientConfig = {}, visible = true) => {
  state.config = config;
  const store = createStore();
  store.set(reviewsState, { visible });
  return {
    ...renderView(
      <Provider store={store}>
        <AgentInterfaceSettings />
      </Provider>
    ),
    store,
  };
};

const toggle = (name: string) => screen.getByRole('switch', { name });

async function expectReveal(
  container: HTMLElement,
  id: string,
  focus: 'row' | 'switch',
  afterReveal?: () => Promise<void>
) {
  const control = toggle('Reviews');
  const target = control.closest<HTMLElement>('[data-setting-id]')!;
  const scroll = vi.fn();
  Object.defineProperty(target, 'scrollIntoView', { value: scroll });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const clear = revealSetting(container, id);
  try {
    expect(scroll).toHaveBeenCalled();
    expect(document.activeElement).toBe(focus === 'switch' ? control : target);
    expect(target.hasAttribute('data-settings-highlight')).toBe(true);
    await afterReveal?.();
  } finally {
    clear();
  }
}

describe('Settings > Sidebar', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    reportBoundaryError.mockClear();
    state.localMindroom = true;
    state.showPluginTabs = false;
    state.shownPluginRailTabs = [];
    state.write.mockReset().mockResolvedValue(undefined);
  });

  it('splits offered rail button switches into Navigation and MindRoom sections', () => {
    const { container } = render({ mindroom: { canvas: { enabled: true } } });
    expect(
      Array.from(container.querySelectorAll('[data-settings-heading]'), (el) => el.textContent)
    ).toEqual(['Navigation', 'MindRoom']);
    const sectionTitles = Array.from(
      container.querySelectorAll<HTMLElement>('[data-sequence-card]'),
      (section) =>
        within(section)
          .getAllByRole('switch')
          .map(
            (el) => document.getElementById(el.getAttribute('aria-labelledby') ?? '')?.textContent
          )
    );
    expect(sectionTitles).toEqual([
      [
        'Show Direct Messages in the sidebar',
        'Show Threads in the sidebar',
        'Show Explore Community in the sidebar',
        'Show Create Space in the sidebar',
        'Show Search in the sidebar',
        'Show Help & guides in the sidebar',
      ],
      [
        'Show Canvases in the sidebar',
        'Show Usage in the sidebar',
        'Show Local MindRoom in the sidebar',
      ],
    ]);
  });

  it('leaves out the switches of buttons the deployment or the account cannot show', () => {
    state.localMindroom = false;
    render({
      sidebar: { showThreads: false, showExploreCommunity: false },
      mindroom: { canvas: { enabled: false } },
    });
    expect(screen.getAllByRole('switch')).toEqual([
      toggle('Show Direct Messages in the sidebar'),
      toggle('Show Search in the sidebar'),
      toggle('Show Help & guides in the sidebar'),
      toggle('Show Usage in the sidebar'),
    ]);
    expect(screen.queryByRole('switch', { name: 'Reviews' })).toBeNull();
  });

  it('says where each hidden page stays reachable', () => {
    render({ mindroom: { canvas: { enabled: true } } });
    const description = (name: string) =>
      document.getElementById(toggle(name).getAttribute('aria-describedby') ?? '')?.textContent;
    expect(description('Show Direct Messages in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Threads in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Canvases in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Usage in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Explore Community in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Create Space in the sidebar')).toContain('⋮ menu in Home');
    expect(description('Show Create Space in the sidebar')).toContain('command palette (Ctrl + K)');
    expect(description('Show Search in the sidebar')).toContain('Find anything field');
    expect(description('Show Search in the sidebar')).toContain('with Ctrl + K');
    expect(description('Show Local MindRoom in the sidebar')).toContain(
      'Settings under Local MindRoom'
    );
    expect(description('Show Help & guides in the sidebar')).toContain('Settings under About');
    expect(description('Show Help & guides in the sidebar')).toContain(
      'command palette (Ctrl + K)'
    );
    expect(description('Show Help & guides in the sidebar')).toContain('with Ctrl+/');
  });

  it('shows each stored value and writes the switch that was turned', async () => {
    render();
    expect(toggle('Show Threads in the sidebar').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Show Search in the sidebar').getAttribute('aria-checked')).toBe('false');
    expect(toggle('Show Explore Community in the sidebar').getAttribute('aria-checked')).toBe(
      'false'
    );
    expect(toggle('Show Direct Messages in the sidebar').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Show Help & guides in the sidebar').getAttribute('aria-checked')).toBe('true');

    for (const [name, patch] of [
      ['Show Create Space in the sidebar', { showCreateSpaceInSidebar: false }],
      ['Show Search in the sidebar', { showSearchInSidebar: true }],
      ['Show Help & guides in the sidebar', { showHelpInSidebar: false }],
      ['Show Direct Messages in the sidebar', { showDirectInSidebar: false }],
    ] as const) {
      await act(async () => {
        fireEvent.click(toggle(name));
      });
      expect(state.write).toHaveBeenLastCalledWith(patch);
    }
  });

  it('keeps the unavailable switch reachable from search without allowing a new pin', async () => {
    state.showPluginTabs = true;
    const { container, store } = render({}, false);
    expect(toggle('Reviews').matches(':disabled')).toBe(true);
    expect(
      screen.getByRole('switch', { name: 'Reviews', description: 'Currently unavailable.' })
    ).toBeTruthy();
    await act(async () => {
      toggle('Reviews').click();
    });
    expect(state.write).not.toHaveBeenCalled();
    expect(toggle('Builds').matches(':disabled')).toBe(false);

    const [result] = searchSettings(
      'review requests',
      [],
      translateFromEn,
      {},
      [],
      [{ key: 'example/reviews', label: 'Reviews', description: 'Review requests' }]
    );
    expect(result?.setting.page).toBe('sidebar');
    await expectReveal(container, result!.setting.id, 'row');

    act(() => store.set(reviewsState, { visible: true }));
    expect(toggle('Reviews').matches(':disabled')).toBe(false);
    expect(screen.getByText('Review requests')).toBeTruthy();
    expect(state.write).not.toHaveBeenCalled();
  });

  it.each([{ visible: true }, { dot: true }])(
    'focuses the enabled switch when search reveals a ready tab (%j)',
    async (tabState) => {
      state.showPluginTabs = true;
      const { container, store } = render();
      act(() => store.set(reviewsState, tabState));
      expect(toggle('Reviews').matches(':disabled')).toBe(false);
      await expectReveal(container, 'plugin-rail-tab:example/reviews', 'switch');
    }
  );

  it('keeps focus in the row on unavailable unpin and restores the pin on save failure', async () => {
    state.showPluginTabs = true;
    let rejectWrite!: (error: Error) => void;
    state.write.mockImplementation(async (update) => {
      const { shownPluginRailTabs } =
        typeof update === 'function' ? update(accountSettings()) : update;
      state.shownPluginRailTabs = shownPluginRailTabs ?? [];
    });
    const { store } = render();
    expect(
      screen.getByRole('switch', { name: 'Builds', description: 'Show in sidebar' })
    ).toBeTruthy();
    await act(async () => {
      toggle('Reviews').click();
    });
    act(() => store.set(reviewsState, { visible: false }));
    expect(toggle('Reviews').getAttribute('aria-checked')).toBe('true');
    expect(state.write).toHaveBeenCalledTimes(1);

    state.write.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectWrite = reject;
        })
    );
    const reviews = toggle('Reviews');
    const row = screen.getByRole('group', { name: 'Reviews' });
    reviews.focus();
    expect(document.activeElement).toBe(reviews);
    act(() => reviews.click());
    expect(document.activeElement).toBe(row);
    expect(reviews.getAttribute('aria-checked')).toBe('false');
    expect(reviews.matches(':disabled')).toBe(true);

    await act(async () => rejectWrite(new Error('offline')));
    expect(reviews.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('Could not save the change');
    expect(document.activeElement).toBe(row);

    const builds = toggle('Builds');
    builds.focus();
    await act(async () => reviews.click());
    expect(state.shownPluginRailTabs).toEqual([]);
    expect(reviews.matches(':disabled')).toBe(true);
    expect(document.activeElement).toBe(builds);
    await act(async () => reviews.click());
    expect(reviews.getAttribute('aria-checked')).toBe('false');
    expect(state.write).toHaveBeenCalledTimes(3);
  });

  it('isolates a tab whose hook throws', async () => {
    state.showPluginTabs = true;
    const { store, container } = render();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => store.set(reviewsState, { visible: true, failure: new Error('not ready') }));
    expect(toggle('Reviews').matches(':disabled')).toBe(true);
    expect(toggle('Builds').matches(':disabled')).toBe(false);
    await expectReveal(container, 'plugin-rail-tab:example/reviews', 'row');
    expect(reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[plugin example@1.0.0] not ready' }),
      expect.any(String)
    );
  });

  it.each([false, true])(
    'keeps search focus and highlight when a pending tab resolves as unavailable (pinned: %s)',
    async (pinned) => {
      state.showPluginTabs = true;
      if (pinned) state.shownPluginRailTabs = ['example/reviews'];
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      const { store, container } = render();
      await act(async () => store.set(reviewsState, { visible: false, failure: promise }));
      expect(toggle('Reviews').matches(':disabled')).toBe(!pinned);
      expect(toggle('Builds').matches(':disabled')).toBe(false);

      await expectReveal(container, 'plugin-rail-tab:example/reviews', 'row', async () => {
        await act(async () => resolve());
        const control = toggle('Reviews');
        expect(control.matches(':disabled')).toBe(!pinned);
        const tile = control.closest('[data-setting-id]');
        expect(tile?.hasAttribute('data-settings-highlight')).toBe(true);
        expect(document.activeElement).toBe(tile);
      });
    }
  );
});
