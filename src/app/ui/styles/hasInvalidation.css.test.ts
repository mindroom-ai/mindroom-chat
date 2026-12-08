import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { list, parse as parseStylesheet, type Rule } from 'postcss';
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

const isDocumentRoot = (token: Selector) =>
  (token.type === SelectorType.Tag &&
    token.namespace === null &&
    /^(html|body)$/i.test(token.name)) ||
  (token.type === SelectorType.Pseudo && token.name === 'root');

function subjectIsAnchored(subject: Selector[]): boolean {
  // First-letter and first-line force whole-subtree invalidation, even with a class. The parser
  // treats their legacy single-colon forms as pseudo-classes.
  if (
    subject.some(
      (token) =>
        (token.type === SelectorType.PseudoElement || token.type === SelectorType.Pseudo) &&
        /^(first-letter|first-line)$/i.test(token.name)
    )
  ) {
    return false;
  }
  // The parser represents classes and IDs as attributes too. Without a direct anchor, Blink can
  // keep a tag feature instead of narrowing to the classes in an :is() or :where() list.
  if (subject.some((token) => token.type === SelectorType.Attribute || isDocumentRoot(token))) {
    return true;
  }
  if (subject.some((token) => token.type === SelectorType.Tag)) return false;
  return subject.some(
    (token) =>
      token.type === SelectorType.Pseudo &&
      isAlternativeList(token.name) &&
      Array.isArray(token.data) &&
      token.data.length > 0 &&
      token.data.every((branch) => subjectIsAnchored(branch.slice(subjectStart(branch))))
  );
}

function needsAnchor(tokens: Selector[]): boolean {
  const start = subjectStart(tokens);
  const subject = tokens.slice(start);
  if (tokens.slice(0, start).some(containsHas) && !subjectIsAnchored(subject)) return true;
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

// Ignore tokens in strings, comments, and escapes when expanding nesting and reading @scope.
const LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*.*?\*\/|\\./.source;
const NESTING = new RegExp(String.raw`${LITERAL}|&|(?<!:):scope(?![\w\\\u0080-\uFFFF-])`, 'gis');
const SCOPE_PARENS = new RegExp(`${LITERAL}|[()]`, 'gs');

function scopeLists(params: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of params.matchAll(SCOPE_PARENS)) {
    if (match[0] === '(') {
      if (depth++ === 0) start = match.index + 1;
    } else if (match[0] === ')' && --depth === 0) {
      const selector = params.slice(start, match.index).trim();
      if (selector) selectors.push(selector);
    }
  }
  return selectors;
}

type SelectorContext = { nesting?: string; scope?: string };

function expandSelector(selectors: string, { nesting, scope }: SelectorContext): string {
  if (!nesting) return selectors;
  return list
    .comma(selectors)
    .map((selector) => {
      const expanded = selector.replace(NESTING, (token) => {
        if (token === '&') return nesting;
        return token.toLowerCase() === ':scope' && scope ? scope : token;
      });
      return expanded === selector ? `${nesting} ${selector}` : expanded;
    })
    .join(', ');
}

function enclosingContexts(parent: Rule['parent']): SelectorContext[] {
  if (parent?.type !== 'rule' && parent?.type !== 'atrule') return [{}];
  const outer = enclosingContexts(parent.parent);
  if (parent.type === 'rule') {
    // Each `&` independently matches the whole parent selector list.
    return outer.map((context) => ({
      ...context,
      nesting: `:is(${expandSelector(parent.selector, context)})`,
    }));
  }
  if (parent.name.toLowerCase() !== 'scope') return outer;
  const selectors = scopeLists(parent.params);
  if (!selectors.length) return outer;
  // Either the scope root or its limit can contribute invalidation features.
  return outer.flatMap((context) =>
    selectors.map((selector) => {
      const scope = `:is(${expandSelector(selector, context)})`;
      return { nesting: scope, scope };
    })
  );
}

function resolvedSelector(rule: Rule): string {
  return enclosingContexts(rule.parent)
    .map((context) => expandSelector(rule.selector, context))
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
  expect(subjectIsAnchored([{ type: SelectorType.Pseudo, name: 'is', data: [] }])).toBe(false);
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

it('rejects subjects Blink widens despite alternatives or a direct class', () => {
  const invalid = [
    '.else:has(.x) > span:is(.warning, .error)',
    '.else:has(.x) > .label::first-letter',
    '.else:has(.x) > .label::first-line',
    '.else:has(.x) > .label:first-line',
  ];
  const valid = [
    '.else:has(.x) > :is(.warning, .error)',
    '.else:has(.x) > span.safe',
    '.else:has(.x) > .label::before',
  ];
  expect(invalidSubjects([...invalid, ...valid].join(', '))).toEqual(invalid);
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

it('checks scope roots and limits, including when the nested rule uses :scope', () => {
  const css = `
    @scope (.else:has(.x)) { span { color: red } }
    @scope (.root) to (.else:has(.x)) { svg { color: red } }
    @scope (.else:has(.x)) { :scope > span { color: red } }
    @scope (.else:has(.x)) { .safe { color: red } }
  `;
  expect(cssViolations(css, 'scoped.css')).toEqual([
    'scoped.css: :is(.else:has(.x)) span',
    'scoped.css: :is(.else:has(.x)) svg',
    'scoped.css: :is(.else:has(.x)) > span',
  ]);
});

it('reads balanced scope lists and combines them with outer rules and scopes', () => {
  const css = `
    .outer:has(.x) {
      @scope ([data-start=")"] /* ( */) {
        @media print { @scope (.inner) { & > span { color: red } } }
      }
    }
  `;
  expect(cssViolations(css, 'scoped.css')).toHaveLength(1);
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
  const staticFiles = Object.keys(import.meta.glob('/src/**/*.css'));
  const rootDir = fileURLToPath(new URL('../../../../', import.meta.url));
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
      if (!HAS.test(css.selector) && !HAS.test(JSON.stringify(css.rule))) return;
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
  // Vitest can replace stylesheet imports with empty strings, including ?raw imports.
  expect(staticFiles).toContain('/src/index.css');
  for (const file of staticFiles) {
    const relativePath = file.slice(1);
    const source = readFileSync(resolve(rootDir, relativePath), 'utf8');
    expect(source.trim().length, file).toBeGreaterThan(0);
    violations.push(...cssViolations(source, relativePath));
  }
  expect(
    violations,
    'Blink shares one :has() invalidation set across the document. ' +
      'Use a narrow class, ID, or attribute subject and avoid ::first-letter and ::first-line.'
  ).toEqual([]);
}, 60_000);
