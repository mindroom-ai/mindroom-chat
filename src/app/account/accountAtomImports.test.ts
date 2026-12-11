import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';
import { TYPE_AWARE_RULES } from '../../../scripts/eslint-shared.mjs';

// The lint rule that keeps module-level atoms on jotai's `atom`, which the account state test
// follows. It covers every file, so the text is linted under two modules.
const eslint = new ESLint({
  cwd: fileURLToPath(new URL('../../../', import.meta.url)),
  overrideConfig: {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: { parserOptions: { project: null } },
    rules: Object.fromEntries(Object.keys(TYPE_AWARE_RULES).map((rule) => [rule, 'off'])),
  },
});
const SHELL_MODULE = 'src/app/shell/accountState.ts';
const ONBOARDING_MODULE = 'src/app/account/onboarding/WelcomeNotice.tsx';

const restrictedImports = async (source: string, filePath = SHELL_MODULE) => {
  const [result] = await eslint.lintText(source, { filePath });
  expect(result?.fatalErrorCount).toBe(0);
  return (result?.messages ?? []).filter((message) => message.ruleId === 'no-restricted-imports');
};

describe('atoms the account state test follows', () => {
  beforeAll(async () => {
    await eslint.calculateConfigForFile(SHELL_MODULE);
  }, 60_000);

  it.each([
    "import { atomWithStorage } from 'jotai/utils';\n\nexport const a = atomWithStorage('k', 1);",
    "import { atomWithReset } from 'jotai/utils';\n\nexport const a = atomWithReset(1);",
    "import { atomWithDefault } from 'jotai/utils';\n\nexport const a = atomWithDefault(() => 1);",
    "import { atom } from 'jotai/vanilla';\n\nexport const a = atom(1);",
    "import { atomWithReducer } from 'jotai/vanilla/utils';\n\nexport const a = atomWithReducer(1, (v: number) => v);",
  ])('rejects an atom made past the recording: %s', async (source) => {
    expect(await restrictedImports(source)).toEqual([
      expect.objectContaining({
        severity: 2,
        message: expect.stringContaining('accountState.test'),
      }),
    ]);
  });

  it('rejects an atom made past the recording in another module', async () => {
    expect(
      await restrictedImports(
        "import { atom } from 'jotai/vanilla';\n\nexport const a = atom(1);",
        ONBOARDING_MODULE
      )
    ).toEqual([
      expect.objectContaining({
        severity: 2,
        message: expect.stringContaining('accountState.test'),
      }),
    ]);
  });

  it.each([
    "import { atom } from 'jotai';\n\nexport const a = atom(1);",
    "import { atomFamily } from 'jotai-family';\nimport { selectAtom } from 'jotai/utils';\n\nexport const f = atomFamily((id: string) => selectAtom(base(id), (v) => v));\ndeclare const base: (id: string) => never;",
  ])('allows jotai atom, keyed families and derived atoms: %s', async (source) => {
    expect(await restrictedImports(source)).toEqual([]);
  });
});
