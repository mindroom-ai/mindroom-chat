import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalIgnores } from 'eslint/config';

import {
  DIRECTIONAL_COMPONENTS,
  LINTED_FILES,
  LOGICAL_SIDES_IN_STYLE_FILES,
  RAW_FOLDS_SURFACES,
  RAW_FOLDS_CONTROLS,
  RAW_FOLDS_OVERLAYS,
  RUNTIME_GLOBALS,
  TYPE_AWARE_RULES,
  createCommonConfigs,
  logicalSidesOverrides,
  rawFoldsRestrictions,
} from './scripts/eslint-shared.mjs';

const ROOT_DIR = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));

// TypeScript on disk: the files tsconfig.json compiles (`src`, `e2e` and config files). The list
// holds only files that exist, because the type-aware rules need each file in the TypeScript
// program; text linted under a made-up path (as surfaceImports.test.ts does) gets the other rules
// only.
function typeScriptFiles() {
  const sources = ['src', 'e2e', 'electron', 'scripts'].flatMap((dir) =>
    fs
      .readdirSync(path.join(ROOT_DIR, dir), { recursive: true })
      .map((file) => path.posix.join(dir, String(file).split(path.sep).join('/')))
  );
  return [
    ...sources,
    'vitest.config.ts',
    'playwright.config.ts',
    'playwright.electron.config.ts',
  ].filter((file) => /\.tsx?$/.test(file));
}

// Glass primitives share surface material and menu styling. Only the adapter itself may use
// the corresponding raw folds components.
const GLASS_RESTRICTIONS = rawFoldsRestrictions(
  RAW_FOLDS_SURFACES,
  'Use the shared surface from src/app/ui/glass/GlassPrimitives instead of the raw folds component.'
);

// Module-level atoms come from jotai's own `atom`, which the account state test follows to find
// account state an account would leave behind (shell/accountState.test.ts); these entry points and
// factories make atoms past it.
const FOLLOWED_ATOM_MESSAGE =
  "Make the atom with `atom` from 'jotai', which the account state test follows (src/app/shell/accountState.test.ts).";
const ATOM_FACTORIES = [
  'atomWithDefault',
  'atomWithLazy',
  'atomWithObservable',
  'atomWithReducer',
  'atomWithRefresh',
  'atomWithReset',
  'atomWithStorage',
];
const TESTS = ['**/*.test.{ts,tsx,js,jsx,mjs,cjs}', '**/__tests__/**'];

const FOLDS_CONTROL_MESSAGE =
  'Use Quiet Glass controls from src/app/ui/kit or ui/glass/GlassPrimitives.';
const DIRECTIONAL_RESTRICTION = {
  group: ['folds'],
  importNames: DIRECTIONAL_COMPONENTS,
  message:
    'Use PopOut and TooltipProvider from src/app/ui/directional, which place them in reading order.',
};
const STANDARD_UI_RESTRICTIONS = [
  { group: ['folds'], importNames: RAW_FOLDS_CONTROLS, message: FOLDS_CONTROL_MESSAGE },
  {
    group: ['folds'],
    importNames: RAW_FOLDS_OVERLAYS,
    message: 'Use ModalLayer, ActionDialog, BottomSheet or FormSheet from src/app/ui for overlays.',
  },
];
const restrictImports = (...patterns) => ({
  'no-restricted-imports': [
    'error',
    {
      paths: [
        ...GLASS_RESTRICTIONS.paths,
        { name: 'jotai/vanilla', message: FOLLOWED_ATOM_MESSAGE },
        { name: 'jotai/vanilla/utils', message: FOLLOWED_ATOM_MESSAGE },
        { name: 'jotai/utils', importNames: ATOM_FACTORIES, message: FOLLOWED_ATOM_MESSAGE },
      ],
      patterns: [...GLASS_RESTRICTIONS.patterns, ...patterns],
    },
  ],
});

const DESKTOP_BRIDGE_MESSAGE =
  'Use desktopBridge or isDesktopApp from src/app/lib/nativeShell instead.';
const DESKTOP_BRIDGE_PROPERTIES = [
  { object: 'window', property: 'mindroomDesktop', message: DESKTOP_BRIDGE_MESSAGE },
  { object: 'globalThis', property: 'mindroomDesktop', message: DESKTOP_BRIDGE_MESSAGE },
];
const DESKTOP_BRIDGE_SYNTAX = [
  {
    selector: [
      "VariableDeclarator[init.name=/^(window|globalThis)$/] > ObjectPattern.id > Property[key.name='mindroomDesktop']",
      "VariableDeclarator[init.name=/^(window|globalThis)$/] > ObjectPattern.id > Property[key.value='mindroomDesktop']",
      "AssignmentExpression[right.name=/^(window|globalThis)$/] > ObjectPattern.left > Property[key.name='mindroomDesktop']",
      "AssignmentExpression[right.name=/^(window|globalThis)$/] > ObjectPattern.left > Property[key.value='mindroomDesktop']",
      "MemberExpression[computed=true][object.name=/^(window|globalThis)$/][property.value='mindroomDesktop']",
    ].join(', '),
    message: DESKTOP_BRIDGE_MESSAGE,
  },
];

const RAW_CONVERSATION_RADIUS = {
  selector: [
    "MemberExpression:matches([computed=false][property.name='R400'], [computed=true][property.value='R400'])",
    ":matches([object.name='radii'], [object.object.name='config'][object.computed=false][object.property.name='radii'], [object.object.name='config'][object.computed=true][object.property.value='radii'])",
  ].join(''),
  message:
    'Use a Quiet Glass corner role from src/app/ui/styles/corners.ts: corner.composer for outer conversation bars, corner.control for 8px insets.',
};

// Domain layers, lowest first (docs/architecture.md "Layers"). A domain imports only domains of a
// lower layer: static, type-only and dynamic imports and re-exports count (the rule does not see an
// inline `import('...')` type), while the folders inside one domain import each other freely.
// Adding a domain means adding it here; src/test/layering.test.ts fails while a folder of src/app
// has no layer.
const LAYERS = [
  ['lib', 'src/boot', 'src/types'],
  ['config', 'i18n', 'preferences', 'routes', 'shortcuts', 'src/sw'],
  ['destinations'],
  ['diagnostics', 'native', 'ui'],
  ['desktop-profiles', 'matrix', 'theme'],
  ['avatars', 'navigation', 'plugins', 'rich-text', 'server-admin', 'ui-actions', 'usage'],
  ['computer', 'emoji', 'event-store', 'models'],
  ['agent-audit', 'approvals', 'bug-reports', 'calls', 'connections', 'editor'],
  ['members', 'messages'],
  ['canvas', 'composer', 'notifications', 'schedules', 'search', 'subagents'],
  ['triggers'],
  ['rooms', 'threads'],
  ['account', 'activity', 'background-jobs', 'quick-capture', 'spaces', 'timeline'],
  ['local-mindroom'],
  ['desktop-access'],
  ['invites', 'room'],
  ['settings', 'tour'],
  ['command-palette'],
  ['sidebar'],
  ['shell'],
  ['src/index.tsx', 'src/client-sdk'],
];
const domainDir = (domain) => (domain.startsWith('src/') ? `./${domain}` : `./src/app/${domain}`);
// One zone per domain: it may import nothing of its own layer or above.
const LAYER_ZONES = LAYERS.flatMap((layer, index) =>
  layer.map((domain) => ({
    target: domainDir(domain),
    from: LAYERS.slice(index)
      .flat()
      .filter((other) => other !== domain)
      .map(domainDir),
    message: `${domain} (layer ${index}) may import only lower layers; see docs/architecture.md "Layers".`,
  }))
);
// Tests and their helpers (the files config/tsconfig.app.json leaves out) may import any layer.
const LAYERS_EXEMPT = [...TESTS, '**/*.test.shared.ts', '**/test-utils/**', '**/testUtils.ts'];

export default [
  // Match ESLint 8's recursive directory ignores and default dotfile/dot-directory ignores
  // (including `.baspowers/` and `.cache/` at any depth).
  globalIgnores([
    '**/node_modules/**',
    '**/dist/**',
    '**/test-results/**',
    '**/playwright-report/**',
    '**/.*/**',
    '**/.*',
  ]),
  ...createCommonConfigs(),
  {
    name: 'mindroom/node-globals',
    files: [
      'scripts/**/*.{js,mjs,cjs}',
      '*.config.{js,mjs,cjs}',
      'eslint.config*.mjs',
      'electron/*.{js,mjs,cjs}',
      'electron/main/**/*.{js,mjs,cjs}',
      'e2e/helpers/**/*.{js,mjs,cjs}',
      'e2e/rtc/**/*.{js,mjs,cjs}',
      'e2e/fixtures/live/**/*.{js,mjs,cjs}',
      'src/app/plugins/__fixtures__/example-plugin/build.mjs',
    ],
    languageOptions: {
      globals: RUNTIME_GLOBALS.node,
    },
  },
  {
    name: 'mindroom/browser-globals',
    files: [
      'src/**/*.{js,jsx,mjs,cjs}',
      'public/**/*.js',
      'ios/Tests/public/**/*.js',
      'e2e/fixtures/**/*.{js,jsx,mjs}',
    ],
    ignores: [
      'src/**/*Worklet.js',
      'src/sw/**',
      'src/app/plugins/__fixtures__/example-plugin/build.mjs',
      'e2e/fixtures/live/**',
    ],
    languageOptions: {
      globals: RUNTIME_GLOBALS.browser,
    },
  },
  {
    name: 'mindroom/audioworklet-globals',
    files: ['src/**/*Worklet.js'],
    languageOptions: {
      globals: RUNTIME_GLOBALS.audioWorklet,
    },
  },
  {
    name: 'mindroom/preload-globals',
    files: ['electron/preload.{ts,js,mjs,cjs}'],
    languageOptions: {
      globals: {
        ...RUNTIME_GLOBALS.browser,
        ...RUNTIME_GLOBALS.node,
      },
    },
  },
  {
    name: 'mindroom/serviceworker-globals',
    files: ['src/sw/**/*.{ts,js,mjs}'],
    languageOptions: {
      globals: RUNTIME_GLOBALS.serviceworker,
    },
  },
  {
    files: LINTED_FILES,
    rules: restrictImports(DIRECTIONAL_RESTRICTION),
  },
  {
    files: ['src/**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    ignores: TESTS,
    rules: {
      ...restrictImports(DIRECTIONAL_RESTRICTION, ...STANDARD_UI_RESTRICTIONS),
      'mindroom/no-raw-folds-element': ['error', FOLDS_CONTROL_MESSAGE],
      'mindroom/no-raw-button': [
        'error',
        'Use KitButton, InlineAction or another shared Quiet Glass control for standard actions.',
      ],
    },
  },
  {
    // CommonJS files load modules with `require`.
    files: ['**/*.cjs'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // Tests build loose doubles and inline components on purpose.
    files: ['**/*.test.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // A spec's own WebKit comes from e2e/helpers/webkit.ts, whose contexts keep Safari's user
    // agent and block the service worker, whose requests Playwright's WebKit does not route.
    files: ['e2e/**/*.{ts,tsx}'],
    ignores: ['e2e/helpers/webkit.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'webkit',
          property: 'launch',
          message: 'Launch WebKit with launchWebKit or onWebKitPage from e2e/helpers/webkit.ts.',
        },
      ],
    },
  },
  {
    // Type-aware rules for the TypeScript that tsconfig.json compiles. Types come from
    // config/tsconfig.strict.json, whose unchecked index access `just strict` enforces.
    files: typeScriptFiles(),
    languageOptions: {
      parserOptions: { project: './config/tsconfig.strict.json', tsconfigRootDir: ROOT_DIR },
    },
    rules: TYPE_AWARE_RULES,
  },
  {
    // Only nativeShell.ts reads the Electron preload bridge (property access, destructuring,
    // or bracket lookup). Placed before logicalSidesOverrides, which appends the same syntax
    // checks so neither override drops the other's rules.
    files: ['src/**/*.{ts,tsx,js,jsx,mjs}'],
    ignores: ['src/app/lib/nativeShell.ts'],
    rules: {
      'no-restricted-properties': ['error', ...DESKTOP_BRIDGE_PROPERTIES],
      'no-restricted-syntax': ['error', ...DESKTOP_BRIDGE_SYNTAX],
    },
  },
  ...logicalSidesOverrides('src/', TESTS, {
    base: DESKTOP_BRIDGE_SYNTAX,
    controls: {
      message: 'Use Quiet Glass controls from src/app/ui/kit or a shared dialog layer.',
    },
  }),
  {
    name: 'mindroom/conversation-bar-corners',
    files: [
      'src/app/{composer,editor,background-jobs,timeline/typing}/**/*.css.ts',
      'src/app/calls/transcription/MeetingCaptureStatus.css.ts',
      'src/app/threads/ThreadContextBanner.css.ts',
      'src/app/room/RoomViewHeader*.css.ts',
    ],
    ignores: TESTS,
    rules: {
      // Flat config replaces the whole selector list, so keep both existing syntax checks.
      'no-restricted-syntax': [
        'error',
        ...DESKTOP_BRIDGE_SYNTAX,
        ...LOGICAL_SIDES_IN_STYLE_FILES,
        RAW_CONVERSATION_RADIUS,
      ],
    },
  },
  {
    // Domain layers (LAYERS above). Zones resolve from this directory, so the
    // rule does not depend on the directory ESLint runs in.
    files: ['src/**/*.{ts,tsx,js,jsx,mjs}'],
    ignores: LAYERS_EXEMPT,
    rules: {
      'import/no-restricted-paths': ['error', { basePath: ROOT_DIR, zones: LAYER_ZONES }],
    },
  },
  {
    // The existing directional wrapper alone implements Folds placement in reading order.
    files: ['src/app/ui/directional.tsx'],
    rules: restrictImports(...STANDARD_UI_RESTRICTIONS),
  },
];
