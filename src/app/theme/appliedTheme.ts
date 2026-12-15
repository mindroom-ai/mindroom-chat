import { applyThemeToDom } from './themeBootstrap';
import { notifyAppliedTheme, subscribeAppliedTheme } from './appliedThemeListeners';
import type { Theme } from './useTheme';

/** Applies the theme, marks the root with its kind and name, then notifies subscribers. */
export const applyAppTheme = (theme: Theme): void => {
  applyThemeToDom(theme);
  document.documentElement.dataset.themeKind = theme.kind;
  document.documentElement.dataset.themeName = theme.name;
  notifyAppliedTheme(theme.kind);
};

export { subscribeAppliedTheme };
