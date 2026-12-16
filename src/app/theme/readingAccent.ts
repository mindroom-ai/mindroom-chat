import { color } from 'folds';
import { primaryColors, readingSurfaces, themePalettes } from './colors.css';
import type { Theme } from './useTheme';
import { hexRgb, relativeLuminance } from './hexColor';

const mix = (from: string, to: string, amount: number) => {
  const target = hexRgb(to);
  return `#${hexRgb(from)
    .map((byte, i) =>
      Math.round(byte + ((target[i] ?? byte) - byte) * amount)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
};

const surfaceLimit = (kind: 'light' | 'dark') => {
  const values = readingSurfaces[kind].flatMap(({ Container, ContainerHover, ContainerActive }) =>
    [Container, ContainerHover, ContainerActive].map(relativeLuminance)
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
  const palette = themePalettes[kind];
  const source =
    workspace.themePalette?.primary ??
    primaryColors[workspace.name === 'custom' ? kind : workspace.name];
  const target = palette.onSurface;
  const onPrimary = palette.surface;
  const limit = limits[kind];
  const contrasts = (candidate: string) => {
    const luma = relativeLuminance(candidate);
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
    workspace,
    fonts: workspace.fonts,
    paletteOverrides: Object.entries(overrides).map(([ref, value]) => [ref.slice(4, -1), value]),
    themePalette: Object.freeze({ ...palette, primary, primaryHover, onPrimary }),
  };
  byKind[kind] = theme;
  cache.set(workspace, byKind);
  return theme;
};
