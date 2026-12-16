// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { settingsAtom } from '../../preferences/settings';
import { deploymentThemesAtom, resolveDeploymentThemes } from '../../theme/useTheme';
import { Appearance } from './Appearance';

vi.mock('react-i18next', async (original) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn }),
  };
});
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('offers Custom only for its kind, and falls back visibly after the deployment flips its kind', () => {
  const store = createStore();
  const setCustom = (base: string, label: string) =>
    store.set(
      deploymentThemesAtom,
      resolveDeploymentThemes({
        customTheme: { base, label, fonts: { body: 'Georgia' } },
      })
    );
  store.set(settingsAtom, { ...store.get(settingsAtom), useSystemTheme: true });
  setCustom('nord', 'Polar Night');
  render(
    <Provider store={store}>
      <Appearance requestClose={() => undefined} />
    </Provider>
  );

  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  expect(screen.queryByRole('menuitemradio', { name: 'Polar Night' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Polar Night' }));
  expect(store.get(settingsAtom).darkThemeId).toBe('custom-theme');
  expect(screen.getByRole('button', { name: 'Polar Night' })).toBeTruthy();

  act(() => setCustom('light', ' '));
  expect(screen.getByRole('button', { name: 'Dark' })).toBeTruthy();
  expect(store.get(settingsAtom).darkThemeId).toBe('custom-theme');
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  expect(screen.getByRole('menuitemradio', { name: 'Custom' })).toBeTruthy();
});

it('lets the user turn off the system fallback after fixed Custom is removed', () => {
  const store = createStore();
  store.set(
    deploymentThemesAtom,
    resolveDeploymentThemes({ customTheme: { fonts: { body: 'Georgia' } } })
  );
  store.set(settingsAtom, {
    ...store.get(settingsAtom),
    useSystemTheme: false,
    themeId: 'custom-theme',
  });
  render(
    <Provider store={store}>
      <Appearance requestClose={() => undefined} />
    </Provider>
  );
  expect(screen.getByRole('button', { name: 'Custom' })).toBeTruthy();

  const saved = localStorage.getItem('settings');
  act(() => store.set(deploymentThemesAtom, resolveDeploymentThemes({})));
  expect(localStorage.getItem('settings')).toBe(saved);
  const systemSwitch = screen.getByRole('switch', { name: 'System Theme' });
  expect(systemSwitch.getAttribute('aria-checked')).toBe('true');
  expect(screen.getByText('Dark Theme:')).toBeTruthy();

  fireEvent.click(systemSwitch);
  expect(systemSwitch.getAttribute('aria-checked')).toBe('false');
  expect(store.get(settingsAtom).themeId).toBeUndefined();
  expect(screen.queryByText('Dark Theme:')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  expect(screen.getByRole('menuitemradio', { name: 'Dark' })).toBeTruthy();
});

it('stores a reading choice independently of the workspace and restores it after turning off full theming', () => {
  const store = createStore();
  store.set(
    deploymentThemesAtom,
    resolveDeploymentThemes({
      defaultTheme: 'green',
      defaultApplyThemeToConversations: true,
      defaultConversationAppearance: 'dark',
    })
  );
  render(
    <Provider store={store}>
      <Appearance requestClose={() => undefined} />
    </Provider>
  );
  const switcher = screen.getByRole('switch', { name: 'Apply theme to conversations' });
  expect(switcher.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(switcher);
  expect(store.get(settingsAtom).conversationAppearance).toBeUndefined();
  expect(screen.getByRole('button', { name: 'Green' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'System' }));
  fireEvent.click(switcher);
  expect(switcher.getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('button', { name: 'System' })).toBeNull();
  expect(createStore().get(settingsAtom)).toMatchObject({
    conversationAppearance: 'system',
    applyThemeToConversations: true,
    themeId: undefined,
  });
  fireEvent.click(switcher);
  expect(screen.getByRole('button', { name: 'System' })).toBeTruthy();
});
