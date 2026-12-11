import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import chroma from 'chroma-js';
import { config } from 'folds';
import { expect, it } from 'vitest';
import { ALL_THEME_NAMES } from '../preferences/themeNames';

const require = createRequire(import.meta.url);
const foldsStyles = readFileSync(require.resolve('folds/dist/style.css'), 'utf8');
const colors = readFileSync(new URL('../theme/colors.css.ts', import.meta.url), 'utf8');
const tableStyles = readFileSync(new URL('./ScrollableTable.css.ts', import.meta.url), 'utf8');
const htmlStyles = readFileSync(new URL('./CustomHtml.css.ts', import.meta.url), 'utf8');

const opacityOf = (source: string, style: string) => {
  const rule = source.match(new RegExp(`export const ${style} = style\\(\\{([^}]*)\\}\\);`))?.[1];
  const value = rule?.match(/\bopacity:\s*([\w.]+)\s*(?:,|$)/)?.[1];
  const token = Object.entries(config.opacity).find(([name]) => value === `config.opacity.${name}`);
  if (!token) return Number(value);

  // folds exposes opacity tokens as CSS variables. Use the installed stylesheet's values.
  const variable = token[1].match(/^var\((--[\w-]+)\)$/)?.[1];
  return Number(variable && foldsStyles.match(new RegExp(`${variable}: ([\\d.]+);`))?.[1]);
};

it.each([
  ['Hint', tableStyles, 'Surface'],
  ['Label', tableStyles, 'Surface'],
  ['CodeBlockLabelText', htmlStyles, 'SurfaceVariant'],
  ['DiffMeta', htmlStyles, 'SurfaceVariant'],
  ['ThreadMessageLinkRoom', htmlStyles, 'SurfaceVariant'],
])('%s meets WCAG AA text contrast on every theme', (style, source, tone) => {
  const opacity = opacityOf(source, style);
  expect(opacity).toBeGreaterThanOrEqual(0);
  expect(opacity).toBeLessThanOrEqual(1);

  for (const theme of ALL_THEME_NAMES) {
    const palette = colors.match(
      new RegExp(`^const ${theme}Palette: Palette = \\{([\\s\\S]*?)^\\};`, 'm')
    )?.[1];
    const surface = palette?.match(new RegExp(`^  ${tone}: \\{([^}]*)\\}`, 'm'))?.[1];
    const background = surface?.match(/\bContainer: '(#[\da-f]{6})'/i)?.[1];
    const foreground = surface?.match(/\bOnContainer: '(#[\da-f]{6})'/i)?.[1];
    if (!background || !foreground) throw new Error(`Missing ${tone} colors for ${theme}`);

    const text = chroma.mix(background, foreground, opacity, 'rgb');
    expect(
      chroma.contrast(text, background),
      `${style} on ${theme} ${tone}`
    ).toBeGreaterThanOrEqual(4.5);
  }
});
