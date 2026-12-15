import type { color } from 'folds';

// A colour for every token of the folds colour contract, which `createTheme(color, palette)` takes.
export type Palette = {
  [Group in keyof typeof color]: { [Token in keyof (typeof color)[Group]]: string };
};

const fields = {
  Background: { Container: 'background' },
  Surface: {
    Container: 'surface',
    ContainerHover: 'surfaceHover',
    ContainerActive: 'surfaceActive',
    ContainerLine: 'surfaceLine',
    OnContainer: 'onSurface',
  },
  SurfaceVariant: { Container: 'surfaceVariant' },
  Primary: {
    Main: 'primary',
    MainHover: 'primaryHover',
    OnMain: 'onPrimary',
    Container: 'primaryContainer',
    OnContainer: 'onPrimaryContainer',
  },
} as const satisfies { [Group in keyof Palette]?: Partial<Record<keyof Palette[Group], string>> };

type Fields = typeof fields;
type Field = { [Group in keyof Fields]: Fields[Group][keyof Fields[Group]] }[keyof Fields];

/** Resolved #RRGGBB colours for surfaces that cannot read the app's CSS variables. */
export type ThemePalette = Readonly<Record<Field, string>>;

const fieldsByToken: Partial<Record<keyof Palette, Readonly<Record<string, Field>>>> = fields;

export const themePaletteField = (group: keyof Palette, token: string): Field | undefined =>
  fieldsByToken[group]?.[token];

export const toThemePalette = (palette: Palette): ThemePalette => {
  const projected: Partial<Record<Field, string>> = {};
  for (const group of Object.keys(fields) as (keyof Fields)[]) {
    const tokens: Record<string, string> = palette[group];
    for (const [token, field] of Object.entries<Field>(fields[group])) {
      const value = tokens[token];
      if (value !== undefined) projected[field] = value;
    }
  }
  return Object.freeze(projected as ThemePalette);
};
