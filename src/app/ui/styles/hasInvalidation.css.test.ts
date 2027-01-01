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

const isDocumentRoot = (token: Selector) =>
  token.type === SelectorType.Tag && token.namespace === null && /^(html|body)$/i.test(token.name);

// First-letter and first-line force whole-subtree invalidation, even with a class.
// css-what normalizes their legacy single-colon forms to pseudo-elements.
const isSubtreePseudo = (token: Selector) =>
  (token.type === SelectorType.PseudoElement || token.type === SelectorType.Pseudo) &&
  /^(first-letter|first-line)$/i.test(token.name);

function subjectIsAnchored(subject: Selector[]): boolean {
  if (subject.some(isSubtreePseudo)) return false;
  // The parser represents classes and IDs as attributes too. Without a direct anchor, Blink can
  // keep a tag feature instead of narrowing to the classes in an :is() or :where() list.
  if (subject.some((token) => token.type === SelectorType.Attribute || isDocumentRoot(token))) {
    return true;
  }
  if (subject.some((token) => token.type === SelectorType.Tag)) return false;
  // A broad list can still supply features even if another list is fully anchored.
  const alternativeLists = subject
    .filter((token) => token.type === SelectorType.Pseudo)
    .filter((token) => isAlternativeList(token.name));
  return (
    alternativeLists.length > 0 &&
    alternativeLists.every(
      ({ data }) =>
        Array.isArray(data) &&
        data.length > 0 &&
        data.every((branch) => subjectIsAnchored(branch.slice(subjectStart(branch))))
    )
  );
}

function needsAnchor(tokens: Selector[]): boolean {
  const start = subjectStart(tokens);
  const subject = tokens.slice(start);
  const firstHas = tokens.findIndex(containsHas);
  if (firstHas !== -1) {
    if (subject.some(isSubtreePseudo)) return true;
    if (firstHas < start && !subjectIsAnchored(subject)) return true;

    // Blink also extracts each sibling compound's features. The final compound was checked above.
    let siblingStart: number | undefined;
    for (const [index, token] of tokens.entries()) {
      if (index <= firstHas || !isTraversal(token)) continue;
      if (siblingStart !== undefined && !subjectIsAnchored(tokens.slice(siblingStart, index))) {
        return true;
      }
      siblingStart =
        token.type === SelectorType.Adjacent || token.type === SelectorType.Sibling
          ? index + 1
          : undefined;
    }
  }
  // Blink collects invalidation features for each selector-list branch independently.
  return subject.some(
    (token) =>
      token.type === SelectorType.Pseudo &&
      (isAlternativeList(token.name) || token.name === 'not' || isNthChild(token.name)) &&
      selectorBranches(token).some(needsAnchor)
  );
}

function hasNthChildArgument(tokens: Selector[], inHas = false): boolean {
  return tokens.some(
    (token) =>
      token.type === SelectorType.Pseudo &&
      ((inHas && isNthChild(token.name)) ||
        selectorBranches(token).some((branch) =>
          hasNthChildArgument(branch, inHas || token.name === 'has')
        ))
  );
}

function invalidSubjects(selectors: string): string[] {
  if (!HAS.test(selectors)) return [];
  return parse(selectors)
    .filter((tokens) => needsAnchor(tokens) || hasNthChildArgument(tokens))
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
  // A scope can broaden invalidation through its root, limit, or enclosing style rule.
  sheet.walkAtRules(/^scope$/i, (rule) => {
    if (rule.root() !== sheet) return;
    let hasRelationalSelector = HAS.test(rule.params);
    let parent = rule.parent;
    while (!hasRelationalSelector && (parent?.type === 'rule' || parent?.type === 'atrule')) {
      hasRelationalSelector = parent.type === 'rule' && HAS.test(parent.selector);
      parent = parent.parent;
    }
    if (!hasRelationalSelector) return;
    violations.push(`${file}: @scope ${rule.params}`);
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
  const withRoot = '.room:has(.active) > :is(:root, .control)';
  expect(invalidSubjects(withRoot)).toEqual([withRoot]);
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

it('rejects child indexing inside :has(), even in nested selector lists', () => {
  const invalid = [
    '.bar:has(> .actions > :nth-child(3))',
    ':is(.bar:has(> .actions > :not(:nth-last-child(3)))) > .control',
  ];
  const valid = ['.bar:has(> .folded[data-job-three-actions])', '.bar:nth-child(3):has(> .folded)'];
  expect(invalidSubjects([...invalid, ...valid].join(', '))).toEqual(invalid);
});

it('checks each sibling compound after :has() even when the final subject is anchored', () => {
  const invalid = [
    '.room:has(.active) + :not(.collapsed) .control',
    '.room:has(.active) ~ span .control',
    '.room:has(.active) > .panel + .dock ~ span .control',
  ];
  const valid = [
    '.room:has(.active) + .panel .control',
    '.room:has(.active) > * .control',
    '.panel + span .room:has(.active) > .control',
  ];
  expect(invalidSubjects([...invalid, ...valid].join(', '))).toEqual(invalid);
});

it('rejects subjects Blink widens despite alternatives or a direct class', () => {
  const invalid = [
    '.else:has(.x) > span:is(.warning, .error)',
    '.toolbar:has(.busy) > :is(button, [role="button"]):where(.primary, .secondary)',
    '.else:has(.x) > .label::first-letter',
    '.else:has(.x) > .label::first-line',
    '.else:has(.x)::first-letter',
    '.else:has(.x)::first-line',
  ];
  const valid = [
    '.else:has(.x) > :is(.warning, .error)',
    '.toolbar:has(.busy) > :is(.warning, [role="button"]):where(.primary, .secondary)',
    '.else:has(.x) > span.safe',
    '.else:has(.x) > .label::before',
    '.else:has(.x)::before',
  ];
  expect(invalidSubjects([...invalid, ...valid].join(', '))).toEqual(invalid);
});

it.each([':first-line', '::first-line'])(
  'rejects the %s subject with canonical output',
  (pseudo) => {
    expect(invalidSubjects(`.else:has(.x) > .label${pseudo}`)).toEqual([
      '.else:has(.x) > .label::first-line',
    ]);
  }
);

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

it('rejects :has() in scope roots and limits without duplicate nested violations', () => {
  for (const selector of [':scope', '&', 'span', '.else:has(.x) > span']) {
    expect(
      cssViolations(`@scope (.else:has(.x)) { ${selector} { color: red } }`, 'scoped.css')
    ).toEqual(['scoped.css: @scope (.else:has(.x))']);
  }
  expect(
    cssViolations('@scope (.root) to (.else:has(.x)) { span { color: red } }', 'scoped.css')
  ).toEqual(['scoped.css: @scope (.root) to (.else:has(.x))']);
  expect(
    cssViolations('@scope (.outer:has(.x)) { @scope (.inner:has(.y)) {} }', 'scoped.css')
  ).toEqual(['scoped.css: @scope (.outer:has(.x))']);
});

it('rejects an otherwise plain scope nested inside a :has() style rule', () => {
  expect(cssViolations('@scope (.card) { .safe { color: red } }', 'scoped.css')).toEqual([]);
  for (const selector of [':scope', '&']) {
    const css = `.else:has(.x) { @scope (.inner) { ${selector} { color: red } } }`;
    expect(cssViolations(css, 'scoped.css')).toEqual(['scoped.css: @scope (.inner)']);
  }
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

it('keeps shared CSS selectors safe for :has() invalidation', async () => {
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
      'Anchor the subject and sibling compounds after :has() with a class, ID, or attribute. ' +
      'Keep :has() out of @scope params and enclosing selectors, and away from ' +
      '::first-letter and ::first-line subjects. ' +
      'In WebKit, :nth-child() or :nth-last-child() inside :has() can make unrelated DOM mutations quadratic.'
  ).toEqual([]);
}, 60_000);
