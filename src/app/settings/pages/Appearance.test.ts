// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { getSettings } from '../../preferences/settings';
import { SETTINGS } from '../../preferences/settingsRegistry';
import { Appearance } from './Appearance';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('can describe the whole Appearance page with a single device scope', () => {
  const settings = SETTINGS.filter(({ page }) => page === 'appearance');
  // Use the full registry: only one of fixed theme and the system theme picks is shown at a time.
  expect(new Set(settings.map(({ id }) => id))).toEqual(
    new Set([
      'systemTheme',
      'theme',
      'lightTheme',
      'darkTheme',
      'applyThemeToConversations',
      'conversationAppearance',
      'pageZoom',
      'glassBlur',
      'messageLayout',
      'messageSpacing',
    ])
  );
  expect(new Set(settings.map(({ scope }) => scope))).toEqual(new Set(['device']));
});

it('writes Glass blur immediately and keeps Reset in place at the default', () => {
  render(
    createElement(
      Provider,
      { store: createStore() },
      createElement(Appearance, {
        requestClose: () => undefined,
      })
    )
  );
  const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Glass blur' });
  const reset = screen.getByRole<HTMLButtonElement>('button', { name: 'Reset', exact: true });
  expect(slider.closest('[data-setting-id]')?.getAttribute('data-setting-id')).toBe('glassBlur');
  expect(reset.disabled).toBe(true);

  fireEvent.change(slider, { target: { value: '0' } });
  expect(getSettings().glassBlur).toBe(0);
  expect(slider.getAttribute('aria-valuetext')).toBe('0%');
  expect(screen.getByText('0%')).toBeTruthy();
  expect(reset.disabled).toBe(false);

  fireEvent.click(reset);
  expect(getSettings().glassBlur).toBe(100);
  expect(slider.value).toBe('100');
  expect(document.activeElement).toBe(slider);
  expect(reset.disabled).toBe(true);
});
