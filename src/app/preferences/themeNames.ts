/**
 * The built-in themes by kind, in the order Settings offers them. A theme's ID, which is also the
 * class the document carries while the theme shows, is `<name>-theme`; `theme/colors.css.ts` holds
 * each one's palette.
 */
export const LIGHT_THEME_NAMES = [
  'light',
  'silver',
  'sakura',
  'matcha',
  'catppuccinLatte',
  'gruvboxLight',
  'solarizedLight',
] as const;
export const DARK_THEME_NAMES = [
  'dark',
  'midnight',
  'butter',
  'green',
  'orange',
  'black',
  'ocean',
  'wine',
  'synthwave',
  'catppuccinMocha',
  'dracula',
  'gruvboxDark',
  'nord',
  'rosePine',
  'solarizedDark',
  'tokyoNight',
] as const;

export const ALL_THEME_NAMES = [...LIGHT_THEME_NAMES, ...DARK_THEME_NAMES] as const;

export type ThemeName = (typeof LIGHT_THEME_NAMES)[number] | (typeof DARK_THEME_NAMES)[number];

export const CUSTOM_THEME_NAME = 'custom' as const;
export const CUSTOM_THEME_ID = 'custom-theme' as const;
export type AppThemeName = ThemeName | typeof CUSTOM_THEME_NAME;

/** Theme marks shared by the document and the scoped workspace surfaces. */
export const LIGHT_THEMES = '[data-theme-kind=light]';
export const DARK_THEMES = '[data-theme-kind=dark]';
/** Some built-in dark styles use fixed colors; Custom always takes its own palette. */
export const BUILTIN_DARK_THEMES = `${DARK_THEMES}:where(:not(.${CUSTOM_THEME_ID}))`;

/** A dark document must not style controls inside a light (or Custom) workspace frame. */
export const inDarkTheme = (selector: string, dark = DARK_THEMES): string =>
  `${dark} ${selector}:not(:where([data-workspace-theme]:not(${dark}) *))`;
