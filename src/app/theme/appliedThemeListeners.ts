import type { ThemeName } from '../preferences/themeNames';
import type { ThemeKind } from './useTheme';

type AppliedThemeListener = (kind: ThemeKind, name: ThemeName) => void;
const listeners = new Set<AppliedThemeListener>();

/** Notifies subscribers after a theme has been applied to the document. */
export const notifyAppliedTheme = (kind: ThemeKind, name: ThemeName): void => {
  listeners.forEach((listener) => listener(kind, name));
};

/**
 * Calls `listener` with the theme's kind and name each time a theme has been applied, once the
 * document has its classes and both marks (the browser may not have painted it yet). The theme
 * context changes before that. Returns the unsubscribe.
 */
export const subscribeAppliedTheme = (listener: AppliedThemeListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
