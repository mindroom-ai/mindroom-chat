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
import { SETTINGS } from '../../preferences/settingsRegistry';
import { translateFromEn } from '../../../test/utils/i18n';
import { revealSetting } from '../../ui/settings/revealSetting';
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

const unavailableReviews = () =>
  screen.getByRole('switch', { name: 'Reviews', description: 'Currently unavailable.' });

function expectReveal(container: HTMLElement, id: string, control: HTMLElement) {
  const target = control.closest<HTMLElement>('[data-setting-id]')!;
  const scroll = vi.fn();
  Object.defineProperty(target, 'scrollIntoView', { value: scroll });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const clear = revealSetting(container, id);
  try {
    expect(scroll).toHaveBeenCalled();
    expect(document.activeElement).toBe(control);
    expect(target.hasAttribute('data-settings-highlight')).toBe(true);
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
        'Show Connections in the sidebar',
        'Show Local MindRoom in the sidebar',
      ],
    ]);
  });

  it('focuses each built-in switch from its Sidebar search result', () => {
    const { container } = render({ mindroom: { canvas: { enabled: true } } });
    const sidebar = SETTINGS.filter((setting) => setting.page === 'sidebar');
    const results = searchSettings('sidebar', sidebar, translateFromEn);
    expect(results).toHaveLength(screen.getAllByRole('switch').length);
    for (const { setting, label } of results) {
      expectReveal(container, setting.id, toggle(label));
    }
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
      toggle('Show Connections in the sidebar'),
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
    expect(description('Show Connections in the sidebar')).toContain('⋮ menu in Home');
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

  it('focuses the described unavailable switch from search without allowing a new pin', async () => {
    state.showPluginTabs = true;
    const { container, store } = render({}, false);
    const reviews = unavailableReviews();
    const [result] = searchSettings(
      'review requests',
      [],
      translateFromEn,
      {},
      [],
      [{ key: 'example/reviews', label: 'Reviews', description: 'Review requests' }]
    );
    expect(result?.setting.page).toBe('sidebar');
    expectReveal(container, result!.setting.id, reviews);
    expect(reviews.getAttribute('aria-disabled')).toBe('true');
    await act(async () => reviews.click());
    expect(state.write).not.toHaveBeenCalled();

    act(() => store.set(reviewsState, { visible: true }));
    expect(reviews.hasAttribute('aria-disabled')).toBe(false);
    expect(screen.getByText('Review requests')).toBeTruthy();
    expect(document.activeElement).toBe(reviews);
  });

  it.each([{ visible: true }, { dot: true }])(
    'keeps the focused switch when a ready tab becomes unavailable (%j)',
    (tabState) => {
      state.showPluginTabs = true;
      const { container, store } = render();
      act(() => store.set(reviewsState, tabState));
      const reviews = toggle('Reviews');
      expect(reviews.hasAttribute('aria-disabled')).toBe(false);
      expectReveal(container, 'plugin-rail-tab:example/reviews', reviews);

      act(() => store.set(reviewsState, { visible: false }));
      expect(unavailableReviews()).toBe(reviews);
      expect(reviews.matches(':disabled')).toBe(false);
      expect(document.activeElement).toBe(reviews);
    }
  );

  it('keeps focus on unavailable unpin and restores the pin on save failure', async () => {
    state.showPluginTabs = true;
    state.shownPluginRailTabs = ['example/reviews'];
    let rejectWrite!: (error: Error) => void;
    state.write.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectWrite = reject;
        })
    );
    state.write.mockImplementation(async (update) => {
      const { shownPluginRailTabs } =
        typeof update === 'function' ? update(accountSettings()) : update;
      state.shownPluginRailTabs = shownPluginRailTabs ?? [];
    });
    render({}, false);
    const reviews = unavailableReviews();
    reviews.focus();
    expect(document.activeElement).toBe(reviews);
    act(() => reviews.click());
    expect(document.activeElement).toBe(reviews);
    expect(reviews.getAttribute('aria-checked')).toBe('false');
    expect(reviews.getAttribute('aria-disabled')).toBe('true');

    await act(async () => rejectWrite(new Error('offline')));
    expect(reviews.getAttribute('aria-checked')).toBe('true');
    expect(reviews.hasAttribute('aria-disabled')).toBe(false);
    expect(screen.getByRole('alert').textContent).toContain('Could not save the change');
    expect(document.activeElement).toBe(reviews);

    const builds = toggle('Builds');
    builds.focus();
    await act(async () => reviews.click());
    expect(state.shownPluginRailTabs).toEqual([]);
    expect(document.activeElement).toBe(builds);
    await act(async () => reviews.click());
    expect(reviews.getAttribute('aria-checked')).toBe('false');
    expect(state.write).toHaveBeenCalledTimes(2);
  });

  it('isolates a failing hook without replacing or blocking its saved pin switch', async () => {
    state.showPluginTabs = true;
    state.shownPluginRailTabs = ['example/reviews'];
    const { store } = render();
    const reviews = toggle('Reviews');
    reviews.focus();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => store.set(reviewsState, { failure: new Error('not ready') }));
    expect(unavailableReviews()).toBe(reviews);
    expect(document.activeElement).toBe(reviews);
    expect(reviews.hasAttribute('aria-disabled')).toBe(false);
    expect(toggle('Builds').hasAttribute('aria-disabled')).toBe(false);
    expect(reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[plugin example@1.0.0] not ready' }),
      expect.any(String)
    );
    await act(async () => reviews.click());
    expect(state.write).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps the focused switch across suspension (%s)', async (pinned) => {
    state.showPluginTabs = true;
    if (pinned) state.shownPluginRailTabs = ['example/reviews'];
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const { store } = render();
    const reviews = toggle('Reviews');
    reviews.focus();
    await act(async () => store.set(reviewsState, { failure: promise }));
    expect(unavailableReviews()).toBe(reviews);
    expect(document.activeElement).toBe(reviews);
    expect(reviews.hasAttribute('aria-disabled')).toBe(!pinned);
    expect(reviews.getAttribute('aria-checked')).toBe(String(pinned));

    await act(async () => resolve());
    expect(toggle('Reviews')).toBe(reviews);
    expect(document.activeElement).toBe(reviews);
    expect(reviews.hasAttribute('aria-disabled')).toBe(false);
    expect(reviews.getAttribute('aria-checked')).toBe(String(pinned));
  });
});
