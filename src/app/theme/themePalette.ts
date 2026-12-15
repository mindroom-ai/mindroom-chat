import type { color } from 'folds';

// A colour for every token of the folds colour contract, which `createTheme(color, palette)` takes.
export type Palette = {
  [Group in keyof typeof color]: { [Token in keyof (typeof color)[Group]]: string };
};

export const toThemePalette = ({ Background, Surface, SurfaceVariant, Primary }: Palette) =>
  Object.freeze({
    background: Background.Container,
    surface: Surface.Container,
    surfaceVariant: SurfaceVariant.Container,
    surfaceHover: Surface.ContainerHover,
    surfaceActive: Surface.ContainerActive,
    surfaceLine: Surface.ContainerLine,
    onSurface: Surface.OnContainer,
    primary: Primary.Main,
    primaryHover: Primary.MainHover,
    onPrimary: Primary.OnMain,
    primaryContainer: Primary.Container,
    onPrimaryContainer: Primary.OnContainer,
  });

/** Resolved #RRGGBB colours for surfaces that cannot read the app's CSS variables. */
export type ThemePalette = ReturnType<typeof toThemePalette>;
