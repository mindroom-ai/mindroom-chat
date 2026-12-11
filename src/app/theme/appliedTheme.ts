import { applyThemeToDom, type ResolvedTheme } from './themeBootstrap';
import { notifyAppliedTheme, subscribeAppliedTheme } from './appliedThemeListeners';
import type { Theme } from './useTheme';

/**
 * Applies a theme to the page, sets `data-theme-kind` and `data-theme-name` on the root so CSS
 * and code outside the theme system can follow it, then notifies subscribers.
 */
export const applyAppTheme = (theme: Theme | ResolvedTheme): void => {
  applyThemeToDom(theme);
  const kind = 'themeKind' in theme ? theme.themeKind : theme.kind;
  const name = 'themeName' in theme ? theme.themeName : theme.name;
  document.documentElement.dataset.themeKind = kind;
  document.documentElement.dataset.themeName = name;
  notifyAppliedTheme(kind, name);
};

export { subscribeAppliedTheme };
