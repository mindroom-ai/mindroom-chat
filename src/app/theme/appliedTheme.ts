import { applyThemeToDom, type ResolvedTheme } from './themeBootstrap';
import { notifyAppliedTheme, subscribeAppliedTheme } from './appliedThemeListeners';
import type { Theme } from './useTheme';

/** Applies the theme, marks the root with its kind and name, then notifies subscribers. */
export const applyAppTheme = (theme: Theme | ResolvedTheme): void => {
  applyThemeToDom(theme);
  const kind = 'themeKind' in theme ? theme.themeKind : theme.kind;
  const name = 'themeName' in theme ? theme.themeName : theme.name;
  document.documentElement.dataset.themeKind = kind;
  document.documentElement.dataset.themeName = name;
  notifyAppliedTheme(kind);
};

export { subscribeAppliedTheme };
