import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLIENT_PLUGIN_API_VERSION, SHARED_PACKAGES } from '../../scripts/client-plugins.mjs';
import { syntaxOnlyEslint } from '../test/syntaxOnlyEslint';

// The configs a client plugin outside this repository uses (docs/development.md "A client plugin in
// its own repository"), tried on made-up plugins that link the app in as `.mindroom-chat`.
const ROOT = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
// A link elsewhere in some checkouts.
const NODE_MODULES = realpathSync(path.join(ROOT, 'node_modules'));

/** This run's environment for a child process, without Vitest's variables and these. */
const childEnv = (...unset: string[]) =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('VITEST') && !unset.includes(name)
    )
  );

const madeDirs: string[] = [];
afterAll(() => madeDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A new plugin directory with these files (path in it to text) and the app linked in. */
const pluginDir = (files: Record<string, string>): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'plugin-configs-')));
  madeDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  symlinkSync(ROOT, path.join(dir, '.mindroom-chat'));
  return dir;
};

describe('tsconfig.plugin.strict.json', () => {
  const dir = pluginDir({
    'tsconfig.json': JSON.stringify({
      extends: './.mindroom-chat/tsconfig.plugin.strict.json',
      include: ['src'],
    }),
    'src/index.ts': 'export {};\n',
    // A copy of a shared package the plugin installed, which its types must not come from.
    'node_modules/jotai/package.json': JSON.stringify({ name: 'jotai', types: 'index.d.ts' }),
    'node_modules/jotai/index.d.ts': 'export {};\n',
  });
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (!parsed) throw new Error('no tsconfig.json');
  const realpath = (file: string | undefined) => (file ? realpathSync(file) : '');
  const resolve = (name: string) =>
    ts.resolveModuleName(name, path.join(dir, 'src/index.ts'), parsed.options, ts.sys)
      .resolvedModule?.resolvedFileName;

  it("resolves the client SDK, the testing subpath included, to the app's modules", () => {
    expect(parsed.errors).toEqual([]);
    expect(realpath(resolve('@mindroom/client-sdk/core'))).toBe(
      path.join(ROOT, 'src/client-sdk/core.ts')
    );
    expect(realpath(resolve('@mindroom/client-sdk/testing'))).toBe(
      path.join(ROOT, 'src/client-sdk/testing.ts')
    );
  });

  it("resolves the e2e helpers and Playwright's types to the app's", () => {
    expect(realpath(resolve('@mindroom/e2e/matrix'))).toBe(
      path.join(ROOT, 'e2e/helpers/matrix.ts')
    );
    expect(realpath(resolve('@playwright/test'))).toBe(
      path.join(NODE_MODULES, '@playwright/test/index.d.ts')
    );
  });

  it.each([...SHARED_PACKAGES, 'vitest'])("takes the types of %s from the app's copy", (name) => {
    expect(realpath(resolve(name)).startsWith(`${NODE_MODULES}/`)).toBe(true);
  });

  it("takes jotai's subpath types from the app's copy", () => {
    expect(realpath(resolve('jotai'))).toBe(path.join(NODE_MODULES, 'jotai/dist/index.d.ts'));
    expect(realpath(resolve('jotai/utils'))).toBe(path.join(NODE_MODULES, 'jotai/dist/utils.d.ts'));
    expect(realpath(resolve('jotai/package.json'))).toBe(
      path.join(NODE_MODULES, 'jotai/package.json')
    );
  });

  it("compiles the plugin's files with the app's ambient types and strict flags", () => {
    const ambient = readdirSync(path.join(ROOT, 'src/types')).map((name) =>
      path.join(ROOT, 'src/types', name)
    );
    expect(parsed.fileNames.map(realpath)).toEqual(
      expect.arrayContaining([
        path.join(dir, 'src/index.ts'),
        ...ambient,
        path.join(NODE_MODULES, 'vite/client.d.ts'),
      ])
    );
    expect(parsed.options.noUncheckedIndexedAccess).toBe(true);
    expect(parsed.options.noUnusedLocals).toBe(true);
  });
});

describe('eslint.config.plugin.mjs', () => {
  // A plugin's own config that re-exports it, linted from the plugin's directory as
  // docs/development.md says. Without a TypeScript program here, the type-aware rules stay off.
  const dir = pluginDir({
    'eslint.config.mjs': "export { default } from './.mindroom-chat/eslint.config.plugin.mjs';\n",
    // The resolver resolves nothing from a folder that does not exist, which would leave the
    // boundary rule silent.
    'src/panel.tsx': '',
    'src/panel.test.tsx': '',
    'e2e/panel.spec.ts': '',
  });
  const eslint = syntaxOnlyEslint(dir);
  beforeAll(async () => {
    await eslint.calculateConfigForFile(path.join(dir, 'src/panel.tsx'));
  }, 30_000);

  const lint = async (source: string, file = 'src/panel.tsx') => {
    const [result] = await eslint.lintText(source, { filePath: path.join(dir, file) });
    expect(result?.fatalErrorCount).toBe(0);
    return (result?.messages ?? []).map(({ ruleId, message }) => ({ ruleId, message }));
  };
  const BOUNDARY = {
    ruleId: 'import/no-restricted-paths',
    message: expect.stringContaining(
      'A plugin imports the app only through @mindroom/client-sdk/<subpath>'
    ),
  };

  const sdkRule = (ruleId: string) => ({
    ruleId,
    message: expect.stringContaining('@mindroom/client-sdk/ui'),
  });

  it.each([
    '../.mindroom-chat/src/client-sdk/core',
    '../.mindroom-chat/src/app/plugins/registry',
    // As TypeScript resolves it, to registry.ts.
    '../.mindroom-chat/src/app/plugins/registry.js',
    '../.mindroom-chat/e2e/helpers/matrix',
    path.join(ROOT, 'src/app/plugins/registry'),
  ])('refuses an import of %s, which reaches into the app', async (specifier) => {
    expect(await lint(`import * as app from '${specifier}';\nexport { app };\n`)).toEqual([
      BOUNDARY,
    ]);
  });

  it('passes imports of the client SDK', async () => {
    expect(
      await lint(
        "import { PopOut } from '@mindroom/client-sdk/ui';\nimport { usePluginConfig } from '@mindroom/client-sdk/core';\nexport { PopOut, usePluginConfig };\n"
      )
    ).toEqual([]);
  });

  it.each([
    'Menu',
    'MenuItem',
    'Modal',
    'Dialog',
    'Header',
    'Overlay',
    'OverlayBackdrop',
    'OverlayCenter',
    'Button',
    'Switch',
  ])('directs raw folds %s imports to the SDK', async (name) => {
    expect(await lint(`export { ${name} as Control } from 'folds';`)).toEqual([
      sdkRule('no-restricted-imports'),
    ]);
  });

  it('requires the SDK Button in plugin code and tests', async () => {
    const source = (module: string) => `import { Button as SaveButton } from '${module}';
      export const Panel = () => <form><SaveButton type="submit">Save</SaveButton></form>;`;
    for (const file of ['src/panel.tsx', 'src/panel.test.tsx']) {
      expect(await lint(source('folds'), file)).toEqual([sdkRule('no-restricted-imports')]);
      expect(await lint(source('@mindroom/client-sdk/ui'), file)).toEqual([]);
    }
  });

  it('requires the shared divider in plugin tests as well as runtime code', async () => {
    const testFile = 'src/panel.test.tsx';
    const source = (module: string) => `import { Line as Divider } from '${module}';
      export const Panel = () => <Divider variant="Surface" size="300" />;`;
    for (const file of ['src/panel.tsx', testFile]) {
      expect(await lint(source('folds'), file)).toEqual([sdkRule('no-restricted-imports')]);
    }
    const internal = '../.mindroom-chat/src/app/ui/glass/GlassPrimitives';
    expect(await lint(source(internal), testFile)).toEqual([BOUNDARY]);
    expect(await lint(source('@mindroom/client-sdk/ui'), testFile)).toEqual([]);
  });

  it.each([
    '<input />',
    '<select />',
    '<textarea />',
    '<dialog />',
    '<input data-child={<input type="file" />} />',
  ])('directs raw JSX %s to the SDK in JS, JSX and TSX', async (control) => {
    for (const file of ['src/panel.tsx', 'src/panel.jsx', 'src/panel.js']) {
      expect(await lint(`export const Panel = () => ${control};`, file)).toEqual([
        sdkRule('no-restricted-syntax'),
      ]);
    }
  });

  it.each([
    "import * as Folds from 'folds'; export { Folds };",
    "export { IconButton } from 'folds/dist/components/button/IconButton';",
  ])('rejects a namespace or deep import bypass: %s', async (source) => {
    expect(await lint(source)).toEqual(expect.arrayContaining([sdkRule('no-restricted-imports')]));
  });

  it.each(["{'button'}", "{choice ? 'span' : 'button'}", '{`button`}'])(
    'rejects a raw control made from a Folds layout alias with as=%s',
    async (as) => {
      const source = `import { Box as Layout } from 'folds';
        export const Panel = ({ choice }: { choice: boolean }) => <Layout as=${as} />;`;
      expect(await lint(source)).toEqual([sdkRule('mindroom/no-raw-folds-element')]);
    }
  );

  it.each(['src/panel.js', 'src/panel.jsx', 'src/panel.tsx'])(
    'directs a literal native button to the SDK in %s',
    async (file) => {
      expect(await lint('export const Panel = () => <button>Save</button>;', file)).toEqual([
        sdkRule('mindroom/no-raw-button'),
      ]);
    }
  );

  it.each(['src/panel.test.tsx', 'src/__tests__/panel.jsx', 'e2e/fixtures/panel.tsx'])(
    'preserves the raw field and button test boundary in %s',
    async (file) => {
      const source = 'export const Panel = () => <><button>Fixture action</button><input /></>;';
      expect(await lint(source, file)).toEqual([]);
    }
  );

  it('allows file inputs, native links and SDK kit controls', async () => {
    expect(
      await lint(`import { TextField, ModalLayer, Checkbox, Switch, Button, MenuItem, Line } from '@mindroom/client-sdk/ui';
      import { Box, Icons, color } from 'folds';
      export { Icons, color };
      export const Panel = () => <ModalLayer aria-label="Notes" onClose={() => {}}><Box as="section"><TextField ariaLabel="Note" /><Checkbox aria-label="Share" /><Switch aria-label="Publish" checked={false} /><Button>Save</Button><a href="/notes">Notes</a><MenuItem>Open</MenuItem><Line variant="Surface" size="300" /><input type="file" /></Box></ModalLayer>;`)
    ).toEqual([]);
  });

  it('passes a spec that takes the e2e helpers through @mindroom/e2e and needs no types', async () => {
    expect(
      await lint(
        "import { test } from '@playwright/test';\nimport { createPrivateRoom } from '@mindroom/e2e/matrix';\nexport const room = (options: any) => [test, createPrivateRoom, options];\n",
        'e2e/panel.spec.ts'
      )
    ).toEqual([]);
  });

  it("refuses a spec's import of the e2e helpers by their path, and its own WebKit", async () => {
    const messages = await lint(
      "import { webkit } from '@playwright/test';\nimport { createPrivateRoom } from '../.mindroom-chat/e2e/helpers/matrix';\nexport const open = () => [webkit.launch(), createPrivateRoom];\n",
      'e2e/panel.spec.ts'
    );
    expect(messages).toEqual([
      BOUNDARY,
      {
        ruleId: 'no-restricted-properties',
        message: expect.stringContaining('Launch WebKit with launchWebKit or onWebKitPage'),
      },
    ]);
  });

  it("refuses folds' own PopOut and physical sides in a style", async () => {
    const messages = await lint(
      "import { PopOut } from 'folds';\nexport const Panel = () => <PopOut style={{ paddingLeft: 4 }} />;\n"
    );
    expect(messages.map(({ ruleId }) => ruleId)).toEqual([
      'no-restricted-imports',
      'no-restricted-syntax',
    ]);
  });

  it('scopes browser, AudioWorklet, Node and TS globals by runtime', async () => {
    expect(
      await lint('export const Panel = () => <span>{window.location.href}</span>;\n', 'index.jsx')
    ).toEqual([]);
    expect(await lint('export const page = () => document.title;\n', 'public/frame.js')).toEqual(
      []
    );
    expect(await lint('export const page = () => document.title;\n', 'compat/widget.js')).toEqual(
      []
    );
    expect(
      (await lint('export const env = () => process.env;\n', 'public/frame.js')).map(
        ({ ruleId }) => ruleId
      )
    ).toEqual(['no-undef']);
    expect(
      (await lint('console.log(model);\n', 'public/frame.js')).map(({ ruleId }) => ruleId)
    ).toEqual(['no-undef']);
    expect(
      await lint(
        'export const info = () => [AudioWorkletProcessor, registerProcessor, sampleRate];\n',
        'src/captureWorklet.js'
      )
    ).toEqual([]);
    expect(
      (await lint('console.log(window);\n', 'src/captureWorklet.js')).map(({ ruleId }) => ruleId)
    ).toEqual(['no-undef']);
    expect(
      (await lint('console.log(model);\n', 'scripts/x.mjs')).map(({ ruleId }) => ruleId)
    ).toEqual(['no-undef']);
    expect(await lint('console.log(process.pid);\n', 'build.mjs')).toEqual([]);
    expect((await lint('window = 1;\n', 'src/panel.tsx')).map(({ ruleId }) => ruleId)).toEqual([
      'no-global-assign',
    ]);
  });
});

describe('vitest.config.ts', () => {
  // A plugin whose test imports a package name its build module's resolveId maps to a file of its
  // own, and whose build-only transform would break the test if the unit tests ran it.
  const dir = pluginDir({
    'package.json': JSON.stringify({
      name: 'tested-plugin',
      version: '1.0.0',
      mindroomClientPlugin: {
        id: 'tested',
        apiVersion: CLIENT_PLUGIN_API_VERSION,
        entry: './index.js',
        build: './build.mjs',
      },
    }),
    'index.js': 'export default {};\n',
    'build.mjs':
      "import { fileURLToPath } from 'node:url';\n" +
      "const greeting = fileURLToPath(new URL('./compat/greeting.js', import.meta.url));\n" +
      'export default [\n' +
      "  { name: 'alias', enforce: 'pre', resolveId: (source) => (source === 'old-greeting' ? greeting : null) },\n" +
      "  { name: 'built', apply: 'build', transform: (code) => code.replace('Hello', 'Built') },\n" +
      '];\n',
    'compat/greeting.js': 'export const greeting = (name) => `Hello, ${name}`;\n',
    'src/greeting.test.ts':
      "import { expect, it } from 'vitest';\nimport { greeting } from 'old-greeting';\n" +
      "it('greets', () => expect(greeting('Ada')).toBe('Hello, Ada'));\n",
  });
  const TEST = path.join(dir, 'src/greeting.test.ts');

  /** Runs this app's Vitest with these arguments and variables, without those of this run. */
  const vitest = (args: string[], env: Record<string, string>) =>
    promisify(execFile)(
      process.execPath,
      [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), ...args],
      {
        cwd: ROOT,
        env: {
          ...childEnv(),
          MINDROOM_CLIENT_PLUGINS: dir,
          // childEnv strips the job's cache settings. Disable caching with a fixture-local fallback.
          VITEST_FS_MODULE_CACHE: '0',
          VITEST_FS_MODULE_CACHE_PATH: path.join(dir, '.vitest-cache'),
          ...env,
        },
        maxBuffer: 64 * 1024 * 1024,
        // Ends before the test's own timeout, which would remove the directory it writes into.
        timeout: 110_000,
      }
    );

  /** The test files a run with these variables ran, each with its status. */
  const ranTests = async (env: Record<string, string>) => {
    const report = path.join(dir, 'report.json');
    await vitest(['run', '--reporter=json', `--outputFile=${report}`], env);
    const { testResults } = JSON.parse(readFileSync(report, 'utf8')) as {
      testResults: { name: string; status: string }[];
    };
    return testResults.map(({ name, status }) => [name, status]);
  };

  it("runs only them with MINDROOM_CLIENT_PLUGIN_TESTS_ONLY=1, through the build module's resolveId", async () => {
    const cache = path.join(dir, '.vitest-cache-probe');
    expect(
      await ranTests({
        MINDROOM_CLIENT_PLUGIN_TESTS_ONLY: '1',
        VITEST_FS_MODULE_CACHE_PATH: cache,
      })
    ).toEqual([[TEST, 'passed']]);
    expect(existsSync(cache)).toBe(false);
  }, 120_000);

  it('runs only those of a listed plugin inside src/ with MINDROOM_CLIENT_PLUGIN_TESTS_ONLY=1', async () => {
    // The example plugin's test passes with its build module's transform too.
    const example = path.join(ROOT, 'src/app/plugins/__fixtures__/example-plugin');
    expect(
      await ranTests({ MINDROOM_CLIENT_PLUGINS: example, MINDROOM_CLIENT_PLUGIN_TESTS_ONLY: '1' })
    ).toEqual([[path.join(example, 'index.test.tsx'), 'passed']]);
  }, 120_000);

  it("collects them beside the app's own, and none through the plugin's link to the app", async () => {
    const { stdout } = await vitest(['list', '--filesOnly', '--json'], {});
    const files = (JSON.parse(stdout) as { file: string }[]).map(({ file }) => file);
    expect(files).toContain(path.join(ROOT, 'src/build/pluginConfigs.test.ts'));
    expect(files.filter((file) => file.startsWith(dir))).toEqual([TEST]);
  }, 120_000);
});

describe('playwright.config.ts', () => {
  // A plugin directory with a spec that takes the e2e helpers and Playwright from the app, and one
  // with only a fixture page.
  const withSpecs = pluginDir({
    'tsconfig.json': JSON.stringify({
      extends: './.mindroom-chat/tsconfig.plugin.json',
      include: ['e2e'],
    }),
    'e2e/nested/plugin-configs-probe.spec.ts':
      "import { expect, test } from '@playwright/test';\nimport { createPrivateRoom } from '@mindroom/e2e/matrix';\n" +
      "test('reaches the helpers', () => expect(typeof createPrivateRoom).toBe('function'));\n",
    // Not a spec: Playwright would fail to load it.
    'e2e/unit.test.ts': "throw new Error('loaded a unit test');\n",
  });
  const withoutSpecs = pluginDir({ 'e2e/fixtures/page.html': '<!doctype html>\n' });

  /** The projects and the tests in them that `playwright test --list` finds with these plugin directories. */
  const listed = async (pluginDirs: string | undefined) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        path.join(ROOT, 'node_modules/@playwright/test/cli.js'),
        'test',
        '--list',
        '--reporter=json',
        '--pass-with-no-tests',
        // The made-up plugin directories' files only.
        'plugin-configs-',
      ],
      {
        cwd: ROOT,
        env: {
          ...childEnv('E2E_PLUGIN_DIRS', 'PLAYWRIGHT_WEBKIT_EXECUTABLE'),
          ...(pluginDirs === undefined ? {} : { E2E_PLUGIN_DIRS: pluginDirs }),
        },
        maxBuffer: 64 * 1024 * 1024,
      }
    );
    const report = JSON.parse(stdout) as {
      config: { rootDir: string; projects: { name: string; testDir: string }[] };
      suites: { file: string; specs: { title: string; tests: { projectName: string }[] }[] }[];
      errors: unknown[];
    };
    return {
      projects: report.config.projects.map(({ name, testDir }) => [name, testDir]),
      tests: report.suites.flatMap(({ file, specs }) =>
        specs.flatMap(({ title, tests }) =>
          tests.map(({ projectName }) => [
            projectName,
            realpathSync(path.resolve(report.config.rootDir, file)),
            title,
          ])
        )
      ),
      errors: report.errors,
    };
  };

  it("runs a plugin directory's specs in a project of its own, with the app's helpers", async () => {
    expect(await listed(`${withSpecs}${path.delimiter}${withoutSpecs}`)).toEqual({
      projects: [
        ['chromium', path.join(ROOT, 'e2e')],
        [path.basename(withSpecs), path.join(withSpecs, 'e2e')],
      ],
      tests: [
        [
          path.basename(withSpecs),
          path.join(withSpecs, 'e2e/nested/plugin-configs-probe.spec.ts'),
          'reaches the helpers',
        ],
      ],
      errors: [],
    });
  }, 60_000);

  it('has only the chromium project without plugin directories', async () => {
    expect(await listed(undefined)).toEqual({
      projects: [['chromium', path.join(ROOT, 'e2e')]],
      tests: [],
      errors: [],
    });
  }, 60_000);
});
