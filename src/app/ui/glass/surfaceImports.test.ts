import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';
import { syntaxOnlyEslint } from '../../../test/syntaxOnlyEslint';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const eslint = syntaxOnlyEslint(root);
const consumerPath = 'src/app/ui/glass/SurfaceConsumer.tsx';
const adapterPath = 'src/app/ui/glass/GlassPrimitives.tsx';

async function lint(source: string, filePath = consumerPath) {
  const result = (await eslint.lintText(source, { filePath }))[0]!;
  expect(result.fatalErrorCount).toBe(0);
  return result;
}

describe('shared surface import boundary', () => {
  // Warm up the flat config and plugins separately from the lint probes.
  beforeAll(async () => {
    await eslint.calculateConfigForFile(consumerPath);
  }, 30_000);

  it.each([
    "import { Menu } from 'folds';\n\nexport { Menu };",
    "import { MenuItem } from 'folds';\n\nexport { MenuItem };",
    "import { Modal } from 'folds';\n\nexport { Modal };",
    "import { Dialog } from 'folds';\n\nexport { Dialog };",
    "import { Header } from 'folds';\n\nexport { Header };",
    "import { Line } from 'folds';\n\nexport { Line };",
    "import { Menu as RawMenu } from 'folds';\n\nexport { RawMenu };",
    "export { Dialog } from 'folds';",
    "export { Header as RawHeader } from 'folds';",
    "import * as Folds from 'folds';\n\nexport { Folds };",
    "import Folds from 'folds';\n\nexport { Folds };",
    "import { default as Folds } from 'folds';\n\nexport { Folds };",
    "export { default } from 'folds';",
    "export { default as Folds } from 'folds';",
    "export * from 'folds';",
    "export * as Folds from 'folds';",
    "import { Menu } from 'folds/dist/index.js';\n\nexport { Menu };",
    "export { Dialog } from 'folds/dist/index.js';",
    "import * as Folds from 'folds/dist/index.js';\n\nexport { Folds };",
    "export * from 'folds/dist/index.js';",
    "export { Menu } from 'folds/dist/index';",
    "export { Menu } from 'folds/dist';",
    "export { Menu } from 'folds/dist/components/menu/Menu';",
    "export { Menu } from 'folds/dist/components/menu/Menu.js';",
    "export { Menu } from 'folds/src/components/menu/Menu';",
    "export { Menu } from 'folds/dist/style.css.js';",
  ])('rejects a raw surface bypass: %s', async (source) => {
    const result = await lint(source);
    expect(result.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'no-restricted-imports',
          severity: 2,
          message: expect.stringContaining('ui/glass/GlassPrimitives'),
        }),
      ])
    );
  });

  it.each([
    "import { Box, Icon } from 'folds';\n\nexport { Box, Icon };",
    "import { Box as Menu } from 'folds';\n\nexport { Menu };",
    "export { Box, Icon } from 'folds';",
    "import type { ContainerColor, ModalProps } from 'folds';\n\nexport type { ContainerColor, ModalProps };",
    "import 'folds/dist/style.css';",
    "import { Menu, Header, Line } from './GlassPrimitives';\n\nexport { Menu, Header, Line };",
  ])('allows supported imports: %s', async (source) => {
    const result = await lint(source);
    expect(result.messages).toEqual([]);
  });

  it('allows the adapter declaration, not arbitrary raw imports in the same file', async () => {
    const source = readFileSync(join(root, adapterPath), 'utf8');
    expect((await lint(source, adapterPath)).messages.filter(isImportRestriction)).toEqual([]);
    const probe = `${source}\nexport { Header as RawHeader } from 'folds';`;
    expect((await lint(probe, adapterPath)).messages.filter(isImportRestriction)).toHaveLength(1);
  });

  // Pop-outs and tooltips come from the directional wrappers, which place them in reading order:
  // in any file, and under a made-up path.
  it.each([
    ['PopOut', 'src/app/shell/accountState.ts'],
    ['TooltipProvider', 'src/app/shell/accountState.ts'],
    ['PopOut', 'src/app/messages/content/FileRow.css.ts'],
    ['TooltipProvider', 'src/app/ui/glass/SurfaceConsumer.tsx'],
  ])("rejects folds' own %s in %s", async (name, filePath) => {
    const result = await lint(`import { ${name} } from 'folds';\n\nexport { ${name} };`, filePath);
    expect(result.messages).toEqual([
      expect.objectContaining({
        ruleId: 'no-restricted-imports',
        severity: 2,
        message: expect.stringContaining('src/app/ui/directional'),
      }),
    ]);
  });

  it("lets the directional wrappers import folds' own PopOut and TooltipProvider", async () => {
    const result = await lint(
      "import { PopOut, TooltipProvider } from 'folds';\n\nexport { PopOut, TooltipProvider };",
      'src/app/ui/directional.tsx'
    );
    expect(result.messages).toEqual([]);
  });

  it.each([
    'src/app/ui/glass/GlassPrimitives.test.tsx',
    'src/app/ui/glass/SurfaceConsumer.test.ts',
    'src/app/ui/glass/nested/GlassPrimitives.tsx',
    'src/app/ui/other/GlassPrimitives.tsx',
    'src/app/ui/nav/NavCategoryHeader.tsx',
    'src/app/SurfaceConsumer.js',
    'src/app/SurfaceConsumer.jsx',
  ])('keeps the adapter exception narrow: %s', async (filePath) => {
    const result = await lint("export { Header } from 'folds';", filePath);
    expect(result.messages).toEqual([
      expect.objectContaining({ ruleId: 'no-restricted-imports', severity: 2 }),
    ]);
  });
});

const appConsumer = 'src/app/example/FormConsumer.tsx';
const rawButtonRule = 'mindroom/no-raw-button';
type LintMessage = { ruleId: string | null; message: string };
const isImportRestriction = ({ ruleId }: LintMessage) => ruleId === 'no-restricted-imports';
const isControl = ({ ruleId, message }: LintMessage) =>
  ruleId === 'no-restricted-syntax' && message.includes('src/app/ui/kit');
const isOverlay = ({ ruleId, message }: LintMessage) =>
  ruleId === 'no-restricted-imports' && message.includes('ModalLayer');
const isDesktopBridge = ({ ruleId, message }: LintMessage) =>
  ruleId === 'no-restricted-syntax' && message.includes('desktopBridge');

describe('native Quiet Glass controls and overlay boundary', () => {
  it.each([
    '<input />',
    '<select />',
    '<textarea />',
    '<dialog />',
    '<input data-child={<input type="file" />} />',
    '<input type={"file"} />',
  ])('rejects unguarded intrinsic fields and dialogs: %s', async (control) => {
    expect(
      (await lint(`export const Control = () => ${control};`, appConsumer)).messages.filter(
        isControl
      )
    ).toHaveLength(1);
  });

  it.each([
    'Button',
    'IconButton',
    'Chip',
    'Input',
    'TextArea',
    'Switch',
    'Checkbox',
    'RadioButton',
  ])('rejects aliased imports and re-exports of %s even in shared UI', async (name) => {
    const sources = [
      `import { ${name} as Control } from 'folds'; export { Control };`,
      `export { ${name} as Control } from 'folds';`,
    ];
    for (const source of sources) {
      for (const file of [appConsumer, 'src/app/ui/UnrelatedControl.tsx']) {
        expect((await lint(source, file)).messages).toEqual([
          expect.objectContaining({
            ruleId: 'no-restricted-imports',
            message: expect.stringContaining('Quiet Glass'),
          }),
        ]);
      }
    }
  });

  it('also rejects raw JSX controls in JS sources', async () => {
    const result = await lint(
      'export const Control = () => <textarea />;',
      'src/app/example/control.js'
    );
    expect(result.messages.filter(isControl)).toHaveLength(1);
  });

  it.each(['"button"', '"input"', "{choice ? 'span' : 'button'}", '{`button`}'])(
    'rejects a Folds layout alias rendered as a standard control with as=%s',
    async (as) => {
      const source = `import { Box as Layout } from 'folds';
        export const Probe = ({ choice }: { choice: boolean }) => <Layout as=${as} />;`;
      expect((await lint(source, appConsumer)).messages).toEqual([
        expect.objectContaining({ ruleId: 'mindroom/no-raw-folds-element' }),
      ]);
    }
  );

  it('rejects a direct Folds Button even when it renders a button', async () => {
    const source = `import { Button } from 'folds';
      export const Probe = () => <form><Button as="button" type="submit">Save</Button></form>;`;
    expect((await lint(source, appConsumer)).messages).toEqual([
      expect.objectContaining({ ruleId: 'no-restricted-imports' }),
      expect.objectContaining({ ruleId: 'mindroom/no-raw-folds-element' }),
    ]);
  });

  it('allows kit controls and native links', async () => {
    const source = `import { Box, Icons, color } from 'folds';
      import { KitButton } from '../ui/kit/Button';
      import { Switch } from '../ui/kit/Switch';
      export { Icons, color, Switch };
      export const Probe = () => <Box as="section">
        <form>
          <KitButton type="submit">Save</KitButton>
        </form>
        <a href="/notes">Notes</a>
      </Box>;`;
    expect((await lint(source, appConsumer)).messages).toEqual([]);
  });

  it.each([
    [appConsumer, '<button type="submit">Save</button>'],
    ['src/app/example/control.js', '<button type="button">Save</button>'],
    ['src/app/ui/UnrelatedControl.jsx', '<button />'],
    ['src/app/plugins/__fixtures__/example-plugin/index.tsx', '<button>Save</button>'],
  ])('rejects a literal native button in %s', async (file, button) => {
    const result = await lint(`export const Probe = () => ${button};`, file);
    expect(result.messages).toEqual([
      expect.objectContaining({ ruleId: rawButtonRule, severity: 2 }),
    ]);
  });

  it('allows one specialist opening without hiding its other violations or the next button', async () => {
    const reason = 'The kit root preserves native form and ref semantics.';
    const source = [
      'export const Probe = () => <>',
      `  {/* eslint-disable-next-line mindroom/no-raw-button -- ${reason} */}`,
      '  <button type="button" style={{ paddingLeft: window.mindroomDesktop ? 2 : 0 }}>Kit host</button>',
      '  <button type="button">Ordinary action</button>',
      '</>;',
    ].join('\n');
    const { messages, suppressedMessages } = await lint(source, 'src/app/ui/kit/Button.tsx');
    expect(suppressedMessages).toEqual([
      expect.objectContaining({
        ruleId: 'mindroom/no-raw-button',
        line: 3,
        suppressions: [{ kind: 'directive', justification: reason }],
      }),
    ]);
    expect(messages).toEqual([
      expect.objectContaining({
        line: 3,
        ruleId: 'no-restricted-syntax',
        message: expect.stringContaining('right-to-left languages'),
      }),
      expect.objectContaining({
        line: 3,
        ruleId: 'no-restricted-properties',
        message: expect.stringContaining('desktopBridge'),
      }),
      expect.objectContaining({ line: 4, ruleId: 'mindroom/no-raw-button' }),
    ]);
  });

  it('ties every production native button exception to one opening and a reason', async () => {
    const linter = new Linter({ cwd: root });
    const src = join(root, 'src');
    const blanket = /\beslint-disable(?:-next-line|-line)?(?=\s*(?:--|\*\/|$))/m;
    let count = 0;
    for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:tsx?|jsx?|mjs|cjs)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      const source = readFileSync(file, 'utf8');
      if (!source.includes(rawButtonRule) && !blanket.test(source)) continue;
      const config = await eslint.calculateConfigForFile(file);
      const rule = config?.rules?.[rawButtonRule];
      if (!config || !rule) continue;

      // Keep the actual parser and rule, without resolving imports or running unrelated rules.
      const messages = linter.verify(
        source,
        [
          {
            files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
            languageOptions: config.languageOptions ?? {},
            linterOptions: config.linterOptions ?? {},
            plugins: config.plugins ?? {},
            rules: { [rawButtonRule]: rule },
          },
        ],
        { filename: file }
      );
      expect(
        messages.filter(({ fatal, ruleId }) => fatal || ruleId === rawButtonRule),
        file
      ).toEqual([]);
      const parsed = linter.getSourceCode();
      if (!parsed) throw new Error(`No parsed source for ${file}`);
      const expected = parsed.getAllComments().flatMap((comment) => {
        const match = /^(eslint(?:-disable(?:-next-line|-line)?|-enable)?)(?:\s+|$)([\s\S]*)$/.exec(
          comment.value.trim()
        );
        if (!match) return [];
        const [, kind = '', text = ''] = match;
        const [targets = '', reason = ''] = text
          .split(/(?:^|\s)--+(?:\s+|$)/, 2)
          .map((s) => s.trim());
        if (!targets.includes(rawButtonRule) && (targets || !kind.startsWith('eslint-disable'))) {
          return [];
        }
        const { start, end } = comment.loc!;
        expect(
          { kind, targets, lines: end.line - start.line, reason },
          `${file}:${start.line}`
        ).toEqual({
          kind: 'eslint-disable-next-line',
          targets: rawButtonRule,
          lines: 0,
          reason: expect.stringMatching(/\S/),
        });
        return [
          { line: end.line + 1, suppressions: [{ kind: 'directive', justification: reason }] },
        ];
      });
      const actual = linter
        .getSuppressedMessages()
        .filter(({ ruleId }) => ruleId === rawButtonRule)
        .map(({ line, suppressions }) => ({ line, suppressions }));
      expect(actual, file).toEqual(expected);
      count += expected.length;
    }
    expect(count).toBeLessThanOrEqual(207);
  }, 30_000);

  it.each(['Overlay', 'OverlayBackdrop', 'OverlayCenter'])(
    'restricts %s to overlay owners',
    async (name) => {
      const source = `export { ${name} } from 'folds';`;
      expect((await lint(source, appConsumer)).messages.filter(isOverlay)).toHaveLength(1);
      expect((await lint(source, 'src/app/ui/Layer.tsx')).messages.filter(isOverlay)).toHaveLength(
        1
      );
      expect(
        (await lint(source, 'src/app/ui/OverlayLayer.tsx')).messages.filter(isOverlay)
      ).toHaveLength(1);
      expect((await lint(source, 'src/app/example/Layer.test.tsx')).messages).toEqual([]);
    }
  );

  it('allows the documented import in the overlay implementation', async () => {
    const file = 'src/app/ui/OverlayLayer.tsx';
    const source = readFileSync(join(root, file), 'utf8');
    const { messages, suppressedMessages } = await lint(source, file);
    expect(messages.filter(isOverlay)).toEqual([]);
    expect(suppressedMessages.some(isOverlay)).toBe(true);
  });

  it.each([
    ['<input type="file" />', appConsumer],
    ['<textarea />', 'src/app/ui/kit/Control.test.tsx'],
    ['<input />', 'src/app/example/FormConsumer.test.tsx'],
    ['<button>Fixture action</button>', 'src/app/ui/kit/Control.test.tsx'],
    ['<button>Fixture action</button>', 'src/app/ui/kit/__tests__/Control.jsx'],
  ])('allows %s in %s', async (control, filePath) => {
    expect((await lint(`export const Control = () => ${control};`, filePath)).messages).toEqual([]);
  });

  it('composes new control restrictions with existing physical-side and desktop bridge restrictions', async () => {
    const source = `export const Probe = () => <input style={{ paddingLeft: window['mindroomDesktop'] ? 2 : 0 }} />;`;
    const messages = (await lint(source, appConsumer)).messages;
    expect(messages.filter(isControl)).toHaveLength(1);
    expect(messages.some(({ message }) => message.includes('right-to-left languages'))).toBe(true);
    expect(messages.some(isDesktopBridge)).toBe(true);
    const jsx = (await lint(source, appConsumer.replace(/tsx$/, 'jsx'))).messages;
    expect(jsx.filter(isControl)).toHaveLength(1);
    expect(jsx.some(isDesktopBridge)).toBe(true);
  });

  it.each([
    ['src/app/computer/ComputerScreen.tsx', '<textarea'],
    ['src/app/messages/content/voice/VoiceWaveform.tsx', '<input'],
    ['src/app/rich-text/TaskList.tsx', '<input'],
    ['src/app/ui/kit/NativeSelect.tsx', '<select'],
  ])(
    'allows the documented specialized target but not a second raw control in %s',
    async (file, tag) => {
      const source = readFileSync(join(root, file), 'utf8');
      const { messages, suppressedMessages } = await lint(source, file);
      expect(messages.filter(isControl)).toEqual([]);
      const lines = source.split('\n');
      expect(
        suppressedMessages
          .filter(isControl)
          .map(({ line }) => lines[line - 1]?.trim().match(/^<\w+/)?.[0])
      ).toEqual([tag]);
      const probe = `${source}\nexport const Probe = () => <textarea />;`;
      expect((await lint(probe, file)).messages.filter(isControl)).toHaveLength(1);
    }
  );
});
