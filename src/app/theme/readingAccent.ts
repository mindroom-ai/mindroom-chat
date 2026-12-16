import { color } from 'folds';
import { primaryColors, readingPalettes, themeClasses } from './colors.css';
import type { Theme } from './useTheme';

const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex: string): number =>
  rgb(hex).reduce((sum, byte, i) => {
    const s = byte / 255;
    const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    return sum + linear * ([0.2126, 0.7152, 0.0722][i] ?? 0);
  }, 0);

const mix = (from: string, to: string, amount: number) => {
  const target = rgb(to);
  return `#${rgb(from)
    .map((byte, i) =>
      Math.round(byte + ((target[i] ?? byte) - byte) * amount)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
};

const surfaceLimit = (kind: 'light' | 'dark') => {
  const values = readingPalettes[kind].surfaces.flatMap(
    ({ Container, ContainerHover, ContainerActive }) =>
      [Container, ContainerHover, ContainerActive].map(luminance)
  );
  return kind === 'light' ? Math.min(...values) : Math.max(...values);
};
const cache = new WeakMap<Theme, Partial<Record<'light' | 'dark', Theme>>>();
const limits = { light: surfaceLimit('light'), dark: surfaceLimit('dark') };

/** Keep the accent's hue, but never use a neon frame colour as text on white (or ink on dark). */
export const withReadingAccent = (reading: Theme, workspace: Theme): Theme => {
  const { kind } = reading;
  const byKind = cache.get(workspace) ?? {};
  const cached = byKind[kind];
  if (cached) return cached;
  const { className, palette } = readingPalettes[kind];
  const source =
    workspace.themePalette?.primary ??
    primaryColors[workspace.name === 'custom' ? kind : workspace.name];
  const target = palette.onSurface;
  const onPrimary = palette.surface;
  const limit = limits[kind];
  const contrasts = (candidate: string) => {
    const luma = luminance(candidate);
    const ratio =
      kind === 'light' ? (limit + 0.05) / (luma + 0.05) : (luma + 0.05) / (limit + 0.05);
    return ratio >= 4.5;
  };
  const primary =
    [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
      .map((amount) => mix(source, target, amount))
      .find(contrasts) ?? target;
  const primaryHover = mix(primary, target, 0.1);
  const overrides = {
    [color.Primary.Main]: primary,
    [color.Primary.MainHover]: primaryHover,
    [color.Primary.MainActive]: mix(primary, target, 0.18),
    [color.Primary.MainLine]: mix(primary, target, 0.24),
    [color.Primary.OnMain]: onPrimary,
  };
  const theme: Theme = {
    ...reading,
    classNames: reading.classNames.map((cls) => (cls === themeClasses[kind] ? className : cls)),
    pageColor: palette.background,
    workspace,
    fonts: workspace.fonts,
    paletteOverrides: Object.entries(overrides).map(([ref, value]) => [ref.slice(4, -1), value]),
    themePalette: Object.freeze({ ...palette, primary, primaryHover, onPrimary }),
  };
  byKind[kind] = theme;
  cache.set(workspace, byKind);
  return theme;
};
