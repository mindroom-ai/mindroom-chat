import { mockAdapter, removeAdapter, setAdapter } from '@vanilla-extract/css/adapter';
import { transformCss } from '@vanilla-extract/css/transformCss';
import {
  isTraversal,
  parse,
  SelectorType,
  stringify,
  type PseudoSelector,
  type Selector,
} from 'css-what';
import { parse as parseStylesheet, type Rule } from 'postcss';
import { expect, it, vi } from 'vitest';

const HAS = /:has\(/i;
const subjectStart = (tokens: Selector[]) => tokens.findLastIndex(isTraversal) + 1;
const isAlternativeList = (name: string) => name === 'is' || name === 'where';
const isNthChild = (name: string) => name === 'nth-child' || name === 'nth-last-child';

function selectorBranches(token: PseudoSelector): Selector[][] {
  if (Array.isArray(token.data)) return token.data;
  // The parser leaves `:nth-child(... of <selector-list>)` arguments as raw strings.
  if (!isNthChild(token.name)) return [];
  const ofSelectors = token.data?.match(/\s+of\s+(.+)/is)?.[1];
  return ofSelectors && HAS.test(ofSelectors) ? parse(ofSelectors) : [];
}

const containsHas = (token: Selector): boolean =>
  token.type === SelectorType.Pseudo &&
  (token.name === 'has' || selectorBranches(token).some((branch) => branch.some(containsHas)));

// The parser represents classes and IDs as attributes too. Ignore negative selectors and other
// pseudos. :is() and :where() only supply a feature if every alternative anchors its subject.
const isPositive = (token: Selector): boolean =>
  token.type === SelectorType.Attribute ||
  (token.type === SelectorType.Pseudo &&
    isAlternativeList(token.name) &&
    Array.isArray(token.data) &&
    token.data.length > 0 &&
    token.data.every((s) => s.slice(subjectStart(s)).some(isPositive)));

const isDocumentRoot = (token: Selector) =>
  (token.type === SelectorType.Tag &&
    token.namespace === null &&
    /^(html|body)$/i.test(token.name)) ||
  (token.type === SelectorType.Pseudo && token.name === 'root');

function needsAnchor(tokens: Selector[]): boolean {
  const start = subjectStart(tokens);
  const subject = tokens.slice(start);
  if (
    tokens.slice(0, start).some(containsHas) &&
    !subject.some((token) => isPositive(token) || isDocumentRoot(token))
  ) {
    return true;
  }
  // Blink collects invalidation features for each selector-list branch independently.
  return subject.some(
    (token) =>
      token.type === SelectorType.Pseudo &&
      (isAlternativeList(token.name) || token.name === 'not' || isNthChild(token.name)) &&
      selectorBranches(token).some(needsAnchor)
  );
}

function invalidSubjects(selectors: string): string[] {
  if (!HAS.test(selectors)) return [];
  return parse(selectors)
    .filter(needsAnchor)
    .map((tokens) => stringify([tokens]));
}

// Only replace nesting selectors, not ampersands in strings, comments, or escapes.
const NESTING = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*.*?\*\/|\\.|&/gs;

function resolvedSelector(rule: Rule): string {
  let parent = rule.parent;
  while (parent?.type === 'atrule') parent = parent.parent;
  if (parent?.type !== 'rule') return rule.selector;

  // Each `&` matches the whole parent selector list, independently of any other `&`.
  const scope = `:is(${resolvedSelector(parent)})`;
  return rule.selectors
    .map((selector) => {
      const expanded = selector.replace(NESTING, (token) => (token === '&' ? scope : token));
      return expanded === selector ? `${scope} ${selector}` : expanded;
    })
    .join(', ');
}

function cssViolations(source: string, file: string): string[] {
  const sheet = parseStylesheet(source, { from: file });
  const violations: string[] = [];
  sheet.walkAtRules(/(?:^|-)keyframes$/i, (rule) => {
    rule.remove();
  });
  sheet.walkRules((rule) => {
    for (const invalid of invalidSubjects(resolvedSelector(rule))) {
      violations.push(`${file}: ${invalid}`);
    }
  });
  return violations;
}

it('rejects negation-only and bare tag subjects, including after a nested :has()', () => {
  const invalid = [':has(.p) > :not(.x)', ':has(.p) > span', ':not(:has(.p)) + svg:hover::before'];
  expect(invalidSubjects(`.safe, ${invalid.join(', ')}, :has(.p) > .x`)).toEqual(invalid);
  expect(invalidSubjects(':has(.p) svg')).toEqual([':has(.p) svg']);
  expect(invalidSubjects(':has(.p) > :is(.x, span)')).toHaveLength(1);
  expect(invalidSubjects(':has(.p) > :where(.x, span)')).toHaveLength(1);
  // The parser rejects :is() before creating a token; an empty list must not supply an anchor.
  expect(isPositive({ type: SelectorType.Pseudo, name: 'is', data: [] })).toBe(false);
  expect(invalidSubjects(':nth-child(2n of :has(.p)) > span')).toHaveLength(1);
});

it('allows positive subjects, document roots, and :has() on the subject itself', () => {
  expect(
    invalidSubjects(
      ':has(.p) > .x, :has(.p) [data-x="a, b > c"], :has(.p) ~ #x, .a:has(.b), ' +
        'html:has(.p) body, :has(.p) > :is(.x, [data-x]), :has(.p) > :where(.x, #y)'
    )
  ).toEqual([]);
});

it('checks the subject of each selector-list branch independently of the outer subject', () => {
  const invalid = [
    ':is(.a:has(.p) > :not(.x))',
    ':where(.a:has(.p) > span)',
    ':not(.a:has(.p) > :not(.x))',
    ':is(.a:has(.p) > :not(.x)).safe',
    ':where(:is(.a:has(.p) > span))',
  ];
  expect(invalidSubjects(invalid.join(', '))).toEqual(invalid);
  expect(invalidSubjects(':nth-child(2n of .a:has(.p) > :not(.x))')).toHaveLength(1);
  expect(invalidSubjects(':nth-last-child(2n of :is(.a:has(.p) > span))')).toHaveLength(1);
  expect(
    invalidSubjects(
      ':is(.a:has(.p) > .x, .b), :where(:is(.a:has(.p) > .x)), :not(.a:has(.p) > .x), ' +
        ':nth-child(2n of .a:has(.p) > .x), :nth-last-child(2n of :is(.a:has(.p) > .x))'
    )
  ).toEqual([]);
});

it('checks nested rules against every enclosing rule, across selector lists and at-rules', () => {
  const css = `
    .a:has(.p), .b {
      & > :not(.x) { opacity: 0.5 }
      @media (min-width: 1px) { & > span { color: red } }
      > svg { color: red }
      div { color: red }
      & > .safe { opacity: 0.5 }
      & > .middle { @layer demo { & > em { color: red } } }
    }
  `;
  expect(cssViolations(css, 'nested.css')).toEqual([
    'nested.css: :is(.a:has(.p), .b) > :not(.x)',
    'nested.css: :is(.a:has(.p), .b) > span',
    'nested.css: :is(.a:has(.p), .b) > svg',
    'nested.css: :is(.a:has(.p), .b) div',
    'nested.css: :is(:is(.a:has(.p), .b) > .middle) > em',
  ]);
});

it('resolves repeated & against the parent selector list independently', () => {
  expect(cssViolations('.a:has(.p), :not(.x) { & > & { opacity: .5 } }', 'nested.css')).toEqual([
    'nested.css: :is(.a:has(.p), :not(.x)) > :is(.a:has(.p), :not(.x))',
  ]);
  expect(cssViolations('.a:has(.p), .b { & > .safe { opacity: .5 } }', 'nested.css')).toEqual([]);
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
