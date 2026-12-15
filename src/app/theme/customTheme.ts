import { color } from 'folds';
import type { ClientConfig } from '../config/useClientConfig';
import {
  CUSTOM_THEME_ID,
  CUSTOM_THEME_NAME,
  DARK_THEME_NAMES,
  type ThemeName,
} from '../preferences/themeNames';
import { themeClasses, themePalettes } from './colors.css';
import { roundedRadii } from './config.css';
import { themePaletteField, type ThemePalette } from './themePalette';
import type { Theme } from './useTheme';

type Warn = (message: string) => void;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const hexColor = (value: string): string | undefined => {
  if (/^#[\da-f]{6}$/i.test(value)) return value.toUpperCase();
  if (/^#[\da-f]{3}$/i.test(value)) return value.toUpperCase().replace(/[\dA-F]/g, '$&$&');
  return undefined;
};

// Match one CSS syntax at a time, then check channel and alpha ranges. Both rgb spellings
// are aliases; the restricted alphabet also keeps these values safe in a canvas style element.
const commaRgb = /^rgba?\( *(\d+) *, *(\d+) *, *(\d+)(?: *, *(\d*\.?\d+)(%)?)? *\)$/i;
const spaceRgb = /^rgba?\( *(\d+) +(\d+) +(\d+)(?: *\/ *(\d*\.?\d+)(%)?)? *\)$/i;
const translucentColor = (value: string): string | undefined => {
  if (/^#(?:[\da-f]{4}|[\da-f]{8})$/i.test(value)) return value.toUpperCase();
  const cssWhitespace = value.replace(/[\t\r\n\f]/g, ' ');
  const match = commaRgb.exec(cssWhitespace) ?? spaceRgb.exec(cssWhitespace);
  if (
    match &&
    match.slice(1, 4).every((channel) => Number(channel) <= 255) &&
    Number(match[4] ?? 0) <= (match[5] ? 100 : 1)
  ) {
    return value;
  }
  return undefined;
};

const familyIdent = /^(?:[A-Za-z_]|-[A-Za-z_])[A-Za-z0-9_-]*$/;
const quotedFamily = /^'[\p{L}\p{N} _.-]+'$|^"[\p{L}\p{N} _.-]+"$/u;
const reservedFamily = /^(?:inherit|initial|unset|revert|revert-layer|default|none)$/i;
const genericFamily =
  /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|ui-rounded|math|emoji|fangsong)$/i;
const isFontFamily = (family: string): boolean => {
  if (quotedFamily.test(family)) return true;
  const words = family.split(/ +/);
  return words.every(
    (word, index) =>
      familyIdent.test(word) &&
      !reservedFamily.test(word) &&
      (words.length === 1 || index > 0 || !genericFamily.test(word))
  );
};

const fontStack = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > 240) return undefined;
  const families = trimmed.split(',').map((family) => family.trim());
  if (!families.every(isFontFamily)) return undefined;
  const stack = families.join(', ');
  if (stack.length > 240) return undefined;
  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    !CSS.supports('font-family', stack)
  ) {
    return undefined;
  }
  return stack;
};

const resolveFonts = (input: unknown, warn: Warn): NonNullable<Theme['fonts']> => {
  if (input === undefined) return {};
  if (!isRecord(input)) {
    warn('customTheme.fonts must be an object; ignoring it.');
    return {};
  }
  const fonts: { body?: string; mono?: string } = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'body' && key !== 'mono') {
      warn(`Unknown customTheme.fonts.${key}; ignoring it.`);
      continue;
    }
    const stack = fontStack(value);
    if (stack) fonts[key] = stack;
    else warn(`customTheme.fonts.${key} needs a valid local font stack; ignoring it.`);
  }
  return fonts;
};

const mergePalette = (
  projected: Record<keyof ThemePalette, string>,
  input: unknown,
  overrides: Array<readonly [string, string]>,
  warn: Warn
): boolean => {
  if (input === undefined) return false;
  if (!isRecord(input)) {
    warn('customTheme.palette must be an object; ignoring it.');
    return false;
  }
  let hasColor = false;
  for (const [groupName, tokens] of Object.entries(input)) {
    const key = `customTheme.palette.${groupName}`;
    if (!color || !Object.hasOwn(color, groupName) || !isRecord(tokens)) {
      warn(`${key} must be a known palette group with an object value; ignoring it.`);
      continue;
    }
    const group = groupName as keyof typeof color;
    const references: Record<string, string> = color[group];
    for (const [token, inputColor] of Object.entries(tokens)) {
      const text = typeof inputColor === 'string' ? inputColor.trim() : '';
      const value =
        Object.hasOwn(references, token) && text.length <= 300
          ? (hexColor(text) ?? (group === 'Other' ? translucentColor(text) : undefined))
          : undefined;
      if (!value) {
        warn(`${key}.${token} must be a known token with a valid color; ignoring it.`);
        continue;
      }
      hasColor = true;
      const field = themePaletteField(group, token);
      if (field) projected[field] = value;
      const variable = /^var\((--[\w-]+)/.exec(references[token] ?? '')?.[1];
      if (variable) overrides.push([variable, value]);
    }
  }
  return hasColor;
};

export const resolveCustomTheme = (
  config: ClientConfig | undefined,
  warn: Warn
): Theme | undefined => {
  const input: unknown = config?.customTheme;
  if (input === undefined) return undefined;
  if (!isRecord(input)) {
    warn('customTheme must be an object; ignoring it.');
    return undefined;
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn({ base: true, dark: true, label: true, palette: true, fonts: true }, key)) {
      warn(`Unknown customTheme.${key}; ignoring it.`);
    }
  }
  const base = own(input, 'base');
  const dark = own(input, 'dark');
  let baseName: ThemeName = dark === true ? 'dark' : 'light';
  if (typeof base === 'string' && Object.hasOwn(themeClasses, base)) {
    baseName = base as ThemeName;
  } else if (base !== undefined) {
    warn(`customTheme.base must name a built-in theme; using "${baseName}" instead.`);
  }
  const kind = DARK_THEME_NAMES.some((name) => name === baseName) ? 'dark' : 'light';
  if (dark !== undefined) {
    if (typeof dark !== 'boolean') {
      warn(`customTheme.dark must be a boolean; using the ${kind} kind of base "${baseName}".`);
    } else if (dark !== (kind === 'dark')) {
      warn(`customTheme.dark conflicts with base "${baseName}"; using its ${kind} kind.`);
    }
  }

  const rawLabel = own(input, 'label');
  const label =
    typeof rawLabel === 'string' && !/[\p{Cc}\u2028\u2029]/u.test(rawLabel)
      ? rawLabel.trim() || undefined
      : undefined;
  if (rawLabel !== undefined && label === undefined) {
    warn('customTheme.label must be non-empty text without control characters; ignoring it.');
  }
  const themePalette = { ...themePalettes[baseName] };
  const paletteOverrides: Array<readonly [string, string]> = [];
  const hasColor = mergePalette(themePalette, own(input, 'palette'), paletteOverrides, warn);
  const fonts = resolveFonts(own(input, 'fonts'), warn);
  if (!hasColor && !fonts.body && !fonts.mono) {
    warn('customTheme has no valid palette or font overrides; ignoring it.');
    return undefined;
  }
  return {
    name: CUSTOM_THEME_NAME,
    label,
    id: CUSTOM_THEME_ID,
    kind,
    pageColor: themePalette.background,
    classNames: [CUSTOM_THEME_ID, themeClasses[baseName], `prism-${kind}`, roundedRadii],
    paletteOverrides,
    themePalette: Object.freeze(themePalette),
    fonts,
  };
};
