import { applyThemeToDom } from './themeBootstrap';
import { notifyAppliedTheme, subscribeAppliedTheme } from './appliedThemeListeners';
import type { ThemePalette } from './themePalette';
import type { Theme } from './useTheme';

let appliedCustomPalette: ThemePalette | undefined;

export const getAppliedCustomPalette = (): ThemePalette | undefined => appliedCustomPalette;

/** Applies the theme, marks the root with its kind and name, then notifies subscribers. */
export const applyAppTheme = (theme: Theme): void => {
  applyThemeToDom(theme);
  document.documentElement.dataset.themeName = theme.name;
  appliedCustomPalette = theme.themePalette;
  notifyAppliedTheme(theme.kind);
};

export { subscribeAppliedTheme };
