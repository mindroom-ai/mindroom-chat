import { mockAdapter, removeAdapter, setAdapter } from '@vanilla-extract/css/adapter';
import { transformCss } from '@vanilla-extract/css/transformCss';
import { isTraversal, parse, SelectorType, stringify, type Selector } from 'css-what';
import { parse as parseStylesheet } from 'postcss';
import { expect, it, vi } from 'vitest';

const HAS = /:has\(/i;
const subjectStart = (tokens: Selector[]) => tokens.findLastIndex(isTraversal) + 1;

function containsHas(token: Selector): boolean {
  if (token.type !== SelectorType.Pseudo) return false;
  if (token.name === 'has') return true;
  if (Array.isArray(token.data)) return token.data.some((s) => s.some(containsHas));
  // The parser leaves `:nth-child(... of <selector-list>)` arguments as raw strings.
  if (token.name !== 'nth-child' && token.name !== 'nth-last-child') return false;
  const ofSelectors = token.data?.match(/\s+of\s+(.+)/is)?.[1];
  return (
    !!ofSelectors && HAS.test(ofSelectors) && parse(ofSelectors).some((s) => s.some(containsHas))
  );
}

// The parser represents classes and IDs as attributes too. Ignore negative selectors and other
// pseudos. :is() can only supply a feature if every alternative anchors its own subject.
const isPositive = (token: Selector): boolean =>
  token.type === SelectorType.Attribute ||
  (token.type === SelectorType.Pseudo &&
    token.name === 'is' &&
    Array.isArray(token.data) &&
    token.data.every((s) => s.slice(subjectStart(s)).some(isPositive)));

const isDocumentRoot = (token: Selector) =>
  (token.type === SelectorType.Tag &&
    token.namespace === null &&
    /^(html|body)$/i.test(token.name)) ||
  (token.type === SelectorType.Pseudo && token.name === 'root');

function invalidSubjects(selectors: string): string[] {
  if (!HAS.test(selectors)) return [];
  return parse(selectors)
    .filter((tokens) => {
      const start = subjectStart(tokens);
      const subject = tokens.slice(start);
      return (
        tokens.slice(0, start).some(containsHas) &&
        !subject.some(isPositive) &&
        !subject.some(isDocumentRoot)
      );
    })
    .map((tokens) => stringify([tokens]));
}

function cssViolations(source: string, file: string): string[] {
  const sheet = parseStylesheet(source, { from: file });
  const violations: string[] = [];
  sheet.walkAtRules(/(?:^|-)keyframes$/i, (rule) => {
    rule.remove();
  });
  sheet.walkRules(({ selector }) => {
    for (const invalid of invalidSubjects(selector)) violations.push(`${file}: ${invalid}`);
  });
  return violations;
}

it('rejects negation-only and bare tag subjects, including after a nested :has()', () => {
  const invalid = [':has(.p) > :not(.x)', ':has(.p) > span', ':not(:has(.p)) + svg:hover::before'];
  expect(invalidSubjects(`.safe, ${invalid.join(', ')}, :has(.p) > .x`)).toEqual(invalid);
  expect(invalidSubjects(':has(.p) svg')).toEqual([':has(.p) svg']);
  expect(invalidSubjects(':has(.p) > :is(.x, span)')).toHaveLength(1);
  expect(invalidSubjects(':nth-child(2n of :has(.p)) > span')).toHaveLength(1);
});

it('allows positive subjects, document roots, and :has() on the subject itself', () => {
  expect(
    invalidSubjects(
      ':has(.p) > .x, :has(.p) [data-x="a, b > c"], :has(.p) ~ #x, .a:has(.b), ' +
        'html:has(.p) body, :has(.p) > :is(.x, [data-x])'
    )
  ).toEqual([]);
});

it('reads conditional rules and uses the expanded local class for &', () => {
  const css = transformCss({
    localClassNames: ['local'],
    composedClassLists: [],
    cssObjs: [
      {
        type: 'local',
        selector: 'local',
        rule: { '@media': { print: { selectors: { ':has(.p) &': { color: 'red' } } } } },
      },
    ],
  }).join('\n');
  expect(css).toContain(':has(.p) .local');
  expect(
    cssViolations(`${css}\n/* :has(.p) > span {} */ @media print { :has(.p) svg {} }`, 'sample.css')
  ).toEqual(['sample.css: :has(.p) svg']);
});

it('keeps broad subjects out of the shared :has() invalidation set', async () => {
  const styles = import.meta.glob('/src/**/*.css.ts');
  const staticStyles = import.meta.glob<string>('/src/**/*.css', {
    query: '?raw',
    import: 'default',
  });
  type TransformOptions = Parameters<typeof transformCss>[0];
  const localClassNames: TransformOptions['localClassNames'] = [];
  const composedClassLists: TransformOptions['composedClassLists'] = [];
  const rulesByFile = new Map<string, TransformOptions['cssObjs']>();
  let loadingFile = '';

  vi.resetModules();
  // The shared setup mocks some styles. Unmock the whole graph before loading any of it.
  for (const file of Object.keys(styles)) vi.doUnmock(file);
  setAdapter({
    ...mockAdapter,
    registerClassName: (name) => localClassNames.push(name),
    registerComposition: (composition) => composedClassLists.push(composition),
    appendCss(css) {
      if (css.type !== 'local' && css.type !== 'global' && css.type !== 'selector') return;
      const hasLocalSelector = css.type === 'local' && HAS.test(JSON.stringify(css.rule));
      if (!HAS.test(css.selector) && !hasLocalSelector) return;
      // Vitest gives all styles one file scope. The stack identifies the actual author even if
      // a dependency is evaluated during another stylesheet's import.
      const file =
        new Error().stack?.match(/\/(src\/[^\n]+?\.css\.ts):\d+:\d+/)?.[1] ?? loadingFile;
      const rules = rulesByFile.get(file) ?? [];
      rules.push(css);
      rulesByFile.set(file, rules);
    },
  });
  try {
    for (const [file, load] of Object.entries(styles)) {
      loadingFile = file;
      await load();
    }
  } finally {
    removeAdapter();
  }
  expect(rulesByFile.size).toBeGreaterThan(0);

  // Use the production transform for composed classes, `&`, and selectors inside at-rules.
  const violations = [...rulesByFile].flatMap(([file, cssObjs]) =>
    cssViolations(transformCss({ localClassNames, composedClassLists, cssObjs }).join('\n'), file)
  );
  for (const [file, load] of Object.entries(staticStyles)) {
    violations.push(...cssViolations(await load(), file.slice(1)));
  }
  expect(
    violations,
    'Blink shares one :has() invalidation set across the document. ' +
      'Give the rightmost compound a positive class, ID, or attribute to avoid broad style recalculation.'
  ).toEqual([]);
}, 60_000);
