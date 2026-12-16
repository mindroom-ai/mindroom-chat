import { expect, it } from 'vitest';
import { SETTINGS } from '../../preferences/settingsRegistry';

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
      'messageLayout',
      'messageSpacing',
    ])
  );
  expect(new Set(settings.map(({ scope }) => scope))).toEqual(new Set(['device']));
});
