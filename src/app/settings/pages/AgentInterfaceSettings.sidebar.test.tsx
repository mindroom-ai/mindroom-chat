import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../../config/useClientConfig';
import {
  DEFAULT_MINDROOM_ACCOUNT_SETTINGS,
  type AccountSettings,
} from '../../preferences/accountSettings';
import { AgentInterfaceSettings } from './AgentInterfaceSettings';

const state = vi.hoisted(() => ({
  config: {},
  localMindroom: true,
  showPluginTabs: false,
  shownPluginRailTabs: [] as readonly string[],
  write: vi.fn<(patch: Partial<AccountSettings>) => Promise<void>>(() => Promise.resolve()),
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
          { id: 'reviews', label: 'Reviews', description: 'Review requests', icon: () => null },
          { id: 'builds', label: 'Builds', icon: () => null },
        ],
      },
    },
  ],
}));
vi.mock('../../local-mindroom/useShowLocalMindroom', () => ({
  useShowLocalMindroom: () => state.localMindroom,
}));
// An account that stored Threads and Create Space on and Search off, and never set the rest.
vi.mock('../../matrix/hooks/useAccountSettings', () => ({
  useAccountSettings: () => ({
    ...DEFAULT_MINDROOM_ACCOUNT_SETTINGS,
    showThreadsInSidebar: true,
    showCreateSpaceInSidebar: true,
    showSearchInSidebar: false,
    shownPluginRailTabs: state.shownPluginRailTabs,
  }),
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
vi.mock('folds', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  Switch: ({ value, onChange }: { value: boolean; onChange: (next: boolean) => void }) =>
    React.createElement('button', {
      role: 'switch',
      'aria-checked': value,
      onClick: () => onChange(!value),
    }),
  Text: ({ children, role }: { children?: React.ReactNode; role?: string }) =>
    React.createElement('span', { role }, children),
  color: { Critical: { Main: 'red' } },
}));
vi.mock('../../ui/SequenceCard', () => ({
  SequenceCard: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('section', null, children),
}));
vi.mock('../../ui/SettingTile', () => ({
  SettingTile: ({
    title,
    description,
    after,
    children,
  }: {
    title: string;
    description: string;
    after: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      'div',
      { 'data-title': title, 'data-description': description },
      after,
      children
    ),
}));

const render = (config: ClientConfig = {}) => {
  state.config = config;
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<AgentInterfaceSettings />);
  });
  return renderer;
};

const titles = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => typeof node.props['data-title'] === 'string')
    .map((node) => node.props['data-title'] as string);

const tile = (renderer: ReactTestRenderer, title: string) =>
  renderer.root.find((node) => node.props['data-title'] === title);

describe('Settings > Sidebar', () => {
  afterEach(() => {
    state.localMindroom = true;
    state.showPluginTabs = false;
    state.shownPluginRailTabs = [];
    state.write.mockReset().mockResolvedValue(undefined);
  });

  it('splits offered rail button switches into Navigation and MindRoom sections', () => {
    const renderer = render({ mindroom: { canvas: { enabled: true } } });
    expect(renderer.root.findAllByType('span').map((node) => node.children[0])).toEqual([
      'Navigation',
      'MindRoom',
    ]);
    const sectionTitles = renderer.root
      .findAllByType('section')
      .map((section) =>
        section
          .findAll((node) => typeof node.props['data-title'] === 'string')
          .map((node) => node.props['data-title'] as string)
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
    const renderer = render({
      sidebar: { showThreads: false, showExploreCommunity: false },
      mindroom: { canvas: { enabled: false } },
    });
    expect(titles(renderer)).toEqual([
      'Show Direct Messages in the sidebar',
      'Show Search in the sidebar',
      'Show Help & guides in the sidebar',
      'Show Usage in the sidebar',
    ]);
  });

  it('says where each hidden page stays reachable', () => {
    const renderer = render({ mindroom: { canvas: { enabled: true } } });
    const description = (title: string) => tile(renderer, title).props['data-description'];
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
    const renderer = render();
    const toggle = (title: string) => tile(renderer, title).findByType('button');
    expect(toggle('Show Threads in the sidebar').props['aria-checked']).toBe(true);
    expect(toggle('Show Search in the sidebar').props['aria-checked']).toBe(false);
    expect(toggle('Show Explore Community in the sidebar').props['aria-checked']).toBe(false);
    expect(toggle('Show Direct Messages in the sidebar').props['aria-checked']).toBe(true);
    expect(toggle('Show Help & guides in the sidebar').props['aria-checked']).toBe(true);

    await act(async () => {
      toggle('Show Create Space in the sidebar').props.onClick();
    });
    expect(state.write).toHaveBeenCalledWith({ showCreateSpaceInSidebar: false });
    await act(async () => {
      toggle('Show Search in the sidebar').props.onClick();
    });
    expect(state.write).toHaveBeenLastCalledWith({ showSearchInSidebar: true });
    await act(async () => {
      toggle('Show Help & guides in the sidebar').props.onClick();
    });
    expect(state.write).toHaveBeenLastCalledWith({ showHelpInSidebar: false });
    await act(async () => {
      toggle('Show Direct Messages in the sidebar').props.onClick();
    });
    expect(state.write).toHaveBeenLastCalledWith({ showDirectInSidebar: false });
  });

  it('shows plugin descriptions and snaps a failed plugin toggle back to the saved value', async () => {
    state.showPluginTabs = true;
    let rejectWrite!: (error: Error) => void;
    state.write
      .mockImplementationOnce(async ({ shownPluginRailTabs }) => {
        state.shownPluginRailTabs = shownPluginRailTabs ?? [];
      })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectWrite = reject;
          })
      );
    const renderer = render();
    const reviews = tile(renderer, 'Reviews');
    const toggle = reviews.findByType('button');
    expect(reviews.props['data-description']).toBe('Review requests');
    expect(tile(renderer, 'Builds').props['data-description']).toBe('Show in sidebar');
    expect(toggle.props['aria-checked']).toBe(false);

    await act(async () => {
      toggle.props.onClick();
    });
    expect(state.write).toHaveBeenLastCalledWith({ shownPluginRailTabs: ['example/reviews'] });
    expect(toggle.props['aria-checked']).toBe(true);

    act(() => {
      toggle.props.onClick();
    });
    expect(state.write).toHaveBeenLastCalledWith({ shownPluginRailTabs: [] });
    expect(toggle.props['aria-checked']).toBe(false);

    await act(async () => rejectWrite(new Error('offline')));
    expect(toggle.props['aria-checked']).toBe(true);
    expect(
      reviews.findAllByType('span').find((node) => node.props.role === 'alert')?.children
    ).toEqual(['Could not save the change. Check your connection and try again.']);
  });
});
