import { ESLint } from 'eslint';
import { TYPE_AWARE_RULES } from '../../scripts/eslint-shared.mjs';

// Keep path-specific rules without building a TypeScript program for tsconfig-covered paths.
export const syntaxOnlyEslint = (cwd: string): ESLint =>
  new ESLint({
    cwd,
    overrideConfig: {
      files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
      languageOptions: { parserOptions: { project: null } },
      rules: Object.fromEntries(Object.keys(TYPE_AWARE_RULES).map((rule) => [rule, 'off'])),
    },
  });
