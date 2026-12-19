// @vitest-environment jsdom
import React from 'react';
import { Text } from 'folds';
import type { MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import {
  clearComputerServicePreferenceStore,
  getComputerServicePreferenceAtom,
  loadComputerServicePreference,
} from '../../computer/computerServiceSettings';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { settingsModalAtom } from '../../navigation/settingsModal';
import { SettingsModalRenderer } from '../SettingsModalRenderer';

const ALICE = '@alice:one.example';
const BOB = '@bob:two.example';

const state = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('../../computer/useAgentServers', () => ({
  useOpenIdBindingState: () => 'bound',
  useAgentServerDiscovery: (enabled: boolean) => ({
    urls: enabled ? state.urls : [],
    pending: false,
    unavailable: false,
  }),
}));
vi.mock('../../ui/Modal500', () => ({
  Modal500: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock('../../ui/SettingTile', () => ({
  SettingTile: ({
    focusId,
    description,
    after,
    children,
  }: {
    focusId?: string;
    description?: React.ReactNode;
    after?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <div data-focus-id={focusId}>
      <p data-tile-description="">{description}</p>
      {children}
      {after}
    </div>
  ),
}));
vi.mock('../../ui/settings/SettingSwitchTile', () => ({
  SettingSwitchTile: ({ focusId }: { focusId?: string }) => <div data-focus-id={focusId} />,
}));
vi.mock('../../composer/ComposerSendButton', () => ({
  MID_TURN_CHOICES: [
    { mode: 'steer', label: 'composer.midTurn.steer' },
    { mode: 'queue', label: 'composer.midTurn.queue' },
    { mode: 'auto', label: 'composer.midTurn.auto' },
  ],
}));
vi.mock('../../ui/settings/ChoiceButton', () => ({
  ChoiceButton: ({ value }: { value: string }) => <div data-choice-value={value} />,
}));
vi.mock('../../ui/settings/SettingsSection', () => ({
  SettingsSection: ({
    title,
    children,
  }: {
    title?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <section>
      {title && <h3>{title}</h3>}
      {children}
    </section>
  ),
}));
vi.mock('../../ui/settings/AdvancedFold', () => ({ AdvancedFold: () => null }));
vi.mock('../../computer/ComputerSettings', () => ({ ComputerSettings: () => null }));

const FOUND_HINT = 'Found from your agents, not saved; save it to enter keys here.';
const FOUND_CHOOSE_HINT =
  'Found from your agents, not saved. Choose the server you trust; this device uses it for all rooms.';

let renderer: ReactTestRenderer;
let store: ReturnType<typeof createStore>;
let location: ReturnType<typeof useLocation>;
function LocationObserver() {
  location = useLocation();
  return null;
}

const render = (deploymentUrl?: string, userId = ALICE, showMenu = false) => {
  store.set(settingsModalAtom, showMenu ? {} : { initialPage: 'mindroom' });
  act(() => {
    renderer = create(
      <Provider store={store}>
        <MatrixClientProvider value={{ getUserId: () => userId } as MatrixClient}>
          <ClientConfigProvider
            value={{
              sidebar: { showMindRoom: false },
              mindroom: { computers: { apiUrl: deploymentUrl } },
            }}
          >
            <MemoryRouter initialEntries={['/direct/room/test/?tab=one']}>
              <LocationObserver />
              <ScreenSizeProvider value={ScreenSize.Mobile}>
                <SettingsModalRenderer />
              </ScreenSizeProvider>
            </MemoryRouter>
          </ClientConfigProvider>
        </MatrixClientProvider>
      </Provider>
    );
  });
};
const texts = () => renderer.root.findAllByType(Text).map((node) => node.props.children);
const serverInUseTile = () => renderer.root.findByProps({ 'data-focus-id': 'computerServerInUse' });
const serverDescriptions = () =>
  serverInUseTile()
    .findAllByProps({ 'data-tile-description': '' })
    .map((node) => node.children.join(''));
const findUseButton = (host = 'one.example') =>
  serverInUseTile()
    .findAllByType('button')
    .find((node) => node.findByType(Text).props.children === `Use ${host}`);

beforeEach(() => {
  localStorage.clear();
  clearComputerServicePreferenceStore(ALICE);
  clearComputerServicePreferenceStore(BOB);
  store = createStore();
  state.urls = [];
});

afterEach(() => {
  act(() => renderer?.unmount());
  vi.restoreAllMocks();
});

describe('Agents & servers settings page', () => {
  it('dismisses phone Settings when opening Connections, while Back returns to the menu', () => {
    render(undefined, ALICE, true);
    const openAgents = () => {
      const button = renderer.root
        .findAllByType('button')
        .find((node) =>
          node.findAllByType(Text).some((text) => text.props.children === 'Agents & servers')
        );
      act(() => {
        button!.props.onClick();
      });
    };
    openAgents();
    expect(renderer.root.findAllByType('h3').map((node) => node.children.join(''))).toEqual([
      'Replying',
      'Messages',
      'Connections & computers',
    ]);
    const focusIds = renderer.root
      .findAll((node) => typeof node.props['data-focus-id'] === 'string')
      .map((node) => node.props['data-focus-id']);
    expect(focusIds).toEqual([
      'midTurnSend',
      'showToolCalls',
      'showUsageDetails',
      'connectedAccounts',
      'computerServerInUse',
    ]);

    const back = renderer.root
      .findAllByType('button')
      .find((node) => node.props['aria-label'] === 'Back');
    act(() => {
      back!.props.onClick();
    });
    expect(location.pathname).toBe('/direct/room/test/');
    openAgents();
    const tile = renderer.root.findByProps({ 'data-focus-id': 'connectedAccounts' });
    const shortcut = tile.findByType('button');
    expect(
      shortcut.findAll((node) => typeof node.type === 'string').flatMap((node) => node.children)
    ).toContain('Open Connections');
    act(() => {
      shortcut.props.onClick();
    });
    expect(location.pathname).toBe('/manage-connections/');
    expect(location.search).toBe('?view=overview');
    expect(location.state).toBeNull();
    expect(store.get(settingsModalAtom)).toBeUndefined();
  });

  it('offers to save the server found from the agents only while nothing names one', () => {
    state.urls = ['https://one.example'];
    render();
    expect(texts()).toContain(FOUND_HINT);
    act(() => {
      findUseButton()!.props.onClick();
    });
    expect(loadComputerServicePreference(ALICE)).toBe('https://one.example');
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBe('https://one.example');
    expect(serverDescriptions()).toEqual(['https://one.example']);
    expect(findUseButton()).toBeUndefined();
    expect(texts()).not.toContain(FOUND_HINT);
    act(() => renderer.unmount());
    clearComputerServicePreferenceStore(ALICE);
    store = createStore();
    render('https://computer.example.org');
    expect(findUseButton()).toBeUndefined();
  });

  it('lets each account choose a different server from discovery', () => {
    state.urls = ['https://one.example', 'https://two.example'];
    render();
    act(() => {
      findUseButton('one.example')!.props.onClick();
    });
    expect(serverDescriptions()).toEqual(['https://one.example']);
    act(() => renderer.unmount());

    render(undefined, BOB);
    act(() => {
      findUseButton('two.example')!.props.onClick();
    });
    expect(serverDescriptions()).toEqual(['https://two.example']);
    expect(loadComputerServicePreference(ALICE)).toBe('https://one.example');
    expect(loadComputerServicePreference(BOB)).toBe('https://two.example');
  });

  it('offers a Use button for each of several found servers and saves the chosen origin', () => {
    state.urls = ['https://one.example', 'https://other.example.org:9000'];
    render();
    expect(serverDescriptions()).toEqual([
      FOUND_CHOOSE_HINT,
      'https://one.example',
      'https://other.example.org:9000',
    ]);
    expect(serverInUseTile().findAllByType('button')).toHaveLength(2);
    expect(findUseButton('one.example')).toBeDefined();
    const otherButton = findUseButton('other.example.org:9000');
    expect(otherButton).toBeDefined();

    act(() => {
      otherButton!.props.onClick();
    });

    expect(loadComputerServicePreference(ALICE)).toBe('https://other.example.org:9000');
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBe(
      'https://other.example.org:9000'
    );
    expect(serverDescriptions()).toEqual(['https://other.example.org:9000']);
    expect(serverInUseTile().findAllByType('button')).toHaveLength(0);
    expect(texts()).not.toContain(FOUND_HINT);
    expect(serverDescriptions()).not.toContain(FOUND_CHOOSE_HINT);
  });

  it('labels Use buttons with full origins when found servers share a host', () => {
    state.urls = ['http://localhost:9000', 'https://localhost:9000'];
    render();
    expect(findUseButton('http://localhost:9000')).toBeDefined();
    const httpsButton = findUseButton('https://localhost:9000');
    expect(httpsButton).toBeDefined();

    act(() => {
      httpsButton!.props.onClick();
    });

    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBe('https://localhost:9000');
  });

  it('says so when this device refuses to store the found server and keeps all choices for retry', () => {
    state.urls = ['https://one.example', 'https://other.example.org:9000'];
    render();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    act(() => {
      findUseButton('one.example')!.props.onClick();
    });
    const alert = renderer.root.findAllByType(Text).find((node) => node.props.role === 'alert');
    expect(alert?.props.children).toBe('Could not save the computer service on this device.');
    expect(store.get(getComputerServicePreferenceAtom(ALICE))).toBeNull();
    expect(findUseButton('one.example')).toBeDefined();
    expect(findUseButton('other.example.org:9000')).toBeDefined();
  });
});
