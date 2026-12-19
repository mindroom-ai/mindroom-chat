// The ESLint flat config a client plugin outside this repository re-exports or extends
// (docs/development.md "A client plugin in its own repository"): the rules of the app's own code,
// without its layers, and one more, that the plugin imports the app only through the client SDK.
// The plugin runs this app's ESLint from its own directory, and the type-aware rules take the
// types of the plugin's tsconfig.strict.json there.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalIgnores } from 'eslint/config';
import { createNodeResolver } from 'eslint-plugin-import-x';

import {
  DIRECTIONAL_COMPONENTS,
  LINTED_FILES,
  RAW_FOLDS_SURFACES,
  RAW_FOLDS_CONTROLS,
  RAW_FOLDS_OVERLAYS,
  RESOLVER_EXTENSIONS,
  RUNTIME_GLOBALS,
  TYPE_AWARE_RULES,
  createCommonConfigs,
  logicalSidesOverrides,
  rawFoldsRestrictions,
} from './scripts/eslint-shared.mjs';

const ROOT_DIR = fs.realpathSync(path.dirname(fileURLToPath(import.meta.url)));
const GLASS_RESTRICTIONS = rawFoldsRestrictions(
  [...RAW_FOLDS_SURFACES, ...RAW_FOLDS_OVERLAYS, ...RAW_FOLDS_CONTROLS],
  'Use Quiet Glass surfaces and controls from @mindroom/client-sdk/ui.'
);

// The plugin's end-to-end specs in its e2e/ count as tests, as the app's own do.
const TESTS = ['**/*.test.{ts,tsx,js,jsx,mjs,cjs}', '**/__tests__/**', 'e2e/**'];

const PLUGIN_NODE_JS = [
  'scripts/**/*.{js,mjs,cjs}',
  '*.config.{js,mjs,cjs}',
  'eslint.config*.mjs',
  'build.{js,mjs,cjs}',
  'e2e/helpers/**/*.{js,mjs,cjs}',
  'e2e/rtc/**/*.{js,mjs,cjs}',
  'e2e/fixtures/live/**/*.{js,mjs,cjs}',
];

// Real paths (`symlinks: true`), so an import through a link to the app (`.mindroom-chat`)
// resolves into the app's directories below; and `.js`/`.jsx`/`.mjs` map to TypeScript sources so
// `./registry.js` finds `registry.ts` as TypeScript resolves it.
const pluginResolver = createNodeResolver({
  extensions: RESOLVER_EXTENSIONS,
  extensionAlias: {
    '.js': ['.js', '.ts', '.tsx', '.jsx', '.mjs'],
    '.jsx': ['.jsx', '.ts', '.tsx', '.js', '.mjs'],
    '.mjs': ['.mjs', '.ts', '.tsx', '.js', '.jsx'],
  },
  symlinks: true,
});

export default [
  // Match ESLint 8's recursive directory ignores and default dotfile/dot-directory ignores
  // (including `.mindroom-chat/` and `.cache/` at any depth).
  globalIgnores(['**/node_modules/**', '**/dist/**', '**/.*/**', '**/.*']),
  ...createCommonConfigs({ resolver: pluginResolver }),
  {
    name: 'mindroom/plugin-node-globals',
    files: PLUGIN_NODE_JS,
    languageOptions: {
      globals: RUNTIME_GLOBALS.node,
    },
  },
  {
    name: 'mindroom/plugin-browser-globals',
    files: ['**/*.{js,jsx,mjs,cjs}'],
    ignores: [...PLUGIN_NODE_JS, 'src/**/*Worklet.js'],
    languageOptions: {
      globals: RUNTIME_GLOBALS.browser,
    },
  },
  {
    name: 'mindroom/plugin-audioworklet-globals',
    files: ['src/**/*Worklet.js'],
    languageOptions: {
      globals: RUNTIME_GLOBALS.audioWorklet,
    },
  },
  {
    files: LINTED_FILES,
    rules: {
      'mindroom/no-raw-folds-element': [
        'error',
        'Use Quiet Glass controls from @mindroom/client-sdk/ui.',
      ],
      'no-restricted-imports': [
        'error',
        {
          ...GLASS_RESTRICTIONS,
          patterns: [
            ...GLASS_RESTRICTIONS.patterns,
            {
              group: ['folds'],
              importNames: DIRECTIONAL_COMPONENTS,
              message:
                'Use PopOut and IconTooltip from @mindroom/client-sdk/ui, which place them in reading order.',
            },
          ],
        },
      ],
      // Any file, wherever the plugin is, that imports a module of the app's src/ or e2e/ by its path.
      'import/no-restricted-paths': [
        'error',
        {
          zones: [
            {
              target: path.parse(ROOT_DIR).root,
              from: [path.join(ROOT_DIR, 'src'), path.join(ROOT_DIR, 'e2e')],
              message:
                'A plugin imports the app only through @mindroom/client-sdk/<subpath>, and its specs the e2e helpers through @mindroom/e2e/<helper>.',
            },
          ],
        },
      ],
    },
  },
  {
    files: LINTED_FILES,
    ignores: TESTS,
    rules: {
      'mindroom/no-raw-button': [
        'error',
        'Use Button or another shared control from @mindroom/client-sdk/ui for standard actions.',
      ],
    },
  },
  {
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: TESTS,
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // As in the app's own specs: WebKit comes from @mindroom/e2e/webkit, whose contexts keep
    // Safari's user agent and block the service worker.
    files: ['e2e/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'webkit',
          property: 'launch',
          message: 'Launch WebKit with launchWebKit or onWebKitPage from @mindroom/e2e/webkit.',
        },
      ],
    },
  },
  {
    // Relative to the directory ESLint runs in: the plugin's.
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { project: './tsconfig.strict.json' },
    },
    rules: TYPE_AWARE_RULES,
  },
  ...logicalSidesOverrides('', TESTS, {
    controls: {
      message: 'Use Quiet Glass controls from @mindroom/client-sdk/ui.',
    },
  }),
];
