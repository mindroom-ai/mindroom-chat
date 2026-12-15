// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { settingsAtom } from '../../preferences/settings';
import { deploymentCustomTheme } from '../../theme/customTheme';
import { customThemeAtom } from '../../theme/useTheme';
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
  const setCustom = (dark: boolean) =>
    store.set(
      customThemeAtom,
      deploymentCustomTheme({
        customTheme: { dark, fonts: { body: 'Georgia' } },
      })
    );
  store.set(settingsAtom, { ...store.get(settingsAtom), useSystemTheme: true });
  setCustom(true);
  render(
    <Provider store={store}>
      <Appearance requestClose={() => undefined} />
    </Provider>
  );

  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  expect(screen.queryByRole('menuitemradio', { name: 'Custom' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Custom' }));
  expect(store.get(settingsAtom).darkThemeId).toBe('custom-theme');
  expect(screen.getByRole('button', { name: 'Custom' })).toBeTruthy();

  act(() => setCustom(false));
  expect(screen.getByRole('button', { name: 'Dark' })).toBeTruthy();
  expect(store.get(settingsAtom).darkThemeId).toBe('custom-theme');
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  expect(screen.getByRole('menuitemradio', { name: 'Custom' })).toBeTruthy();
});
