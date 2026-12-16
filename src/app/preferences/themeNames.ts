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

const carriesOneOf = (names: readonly ThemeName[], kind?: 'light' | 'dark'): string => {
  const classes = names.map((name) => `.${name}-theme`);
  if (kind) classes.push(`.${CUSTOM_THEME_ID}:where([data-theme-kind="${kind}"])`);
  return `:is(${classes.join(', ')})`;
};

/** Selects built-in dark themes, for styles that depend on their specific colors. */
export const BUILTIN_DARK_THEMES = carriesOneOf(DARK_THEME_NAMES);

/** Selects built-in light themes and a light Custom theme. */
export const LIGHT_THEMES = carriesOneOf(LIGHT_THEME_NAMES, 'light');
/** Selects built-in dark themes and a dark Custom theme. */
export const DARK_THEMES = carriesOneOf(DARK_THEME_NAMES, 'dark');

/** A dark document must not style controls inside a light (or Custom) workspace frame. */
export const inDarkTheme = (selector: string, dark = DARK_THEMES): string =>
  `${dark} ${selector}:not(:where([data-workspace-theme]:not(${dark}) *))`;
