import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import chroma from 'chroma-js';
import { config } from 'folds';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { ALL_THEME_NAMES } from '../preferences/themeNames';

const require = createRequire(import.meta.url);
const foldsStyles = readFileSync(require.resolve('folds/dist/style.css'), 'utf8');
const colors = readFileSync(new URL('../theme/colors.css.ts', import.meta.url), 'utf8');
const readStyles = (path: string) =>
  ts.createSourceFile(
    path,
    readFileSync(new URL(path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest
  );
const tableStyles = readStyles('./ScrollableTable.css.ts');
const htmlStyles = readStyles('./CustomHtml.css.ts');

const opacityOf = (source: ts.SourceFile, style: string) => {
  const declaration = source.statements
    .filter(ts.isVariableStatement)
    .flatMap(({ declarationList }) => declarationList.declarations)
    .find(({ name }) => ts.isIdentifier(name) && name.text === style)?.initializer;
  const rule = declaration && ts.isCallExpression(declaration) && declaration.arguments[0];
  if (!rule) throw new Error(`Missing style declaration for ${style}`);

  // Only read direct properties, not overrides in selectors or media queries.
  const layers = ts.isArrayLiteralExpression(rule) ? rule.elements : [rule];
  const opacity = layers
    .flatMap((layer) => (ts.isObjectLiteralExpression(layer) ? layer.properties : []))
    .filter(ts.isPropertyAssignment)
    .findLast(
      ({ name }) => (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'opacity'
    );
  if (!opacity) throw new Error(`Missing idle opacity for ${style}`);

  const value = opacity.initializer.getText(source);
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
  ['CodeBlockAction', htmlStyles, 'SurfaceVariant'],
  ['DiffMeta', htmlStyles, 'SurfaceVariant'],
  ['ThreadMessageLinkRoom', htmlStyles, 'SurfaceVariant'],
] as const)('%s meets WCAG AA text contrast on every theme', (style, source, tone) => {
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
      `${style} at opacity ${opacity} on ${theme} ${tone}`
    ).toBeGreaterThanOrEqual(4.5);
  }
});
