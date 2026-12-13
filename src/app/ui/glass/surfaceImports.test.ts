import { readFileSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LEGACY_FOLDS_OVERLAY_FILES,
  LEGACY_RAW_CONTROL_FILES,
} from '../../../../scripts/eslint-legacy-ui.mjs';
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
    "import { Menu, Header } from './GlassPrimitives';\n\nexport { Menu, Header };",
  ])('allows supported imports: %s', async (source) => {
    const result = await lint(source);
    expect(result.messages).toEqual([]);
  });

  it('allows raw primitives only in the adapter implementation', async () => {
    const result = await lint(
      "import { Menu, MenuItem, Modal, Dialog, Header } from 'folds';\n\nexport { Menu, MenuItem, Modal, Dialog, Header };",
      adapterPath
    );
    expect(result.messages).toEqual([]);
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
const isControl = ({ ruleId, message }: { ruleId: string | null; message: string }) =>
  ruleId === 'no-restricted-syntax' && message.includes('src/app/ui/kit');
const isOverlay = ({ ruleId, message }: { ruleId: string | null; message: string }) =>
  ruleId === 'no-restricted-imports' && message.includes('ModalLayer');

describe('native Quiet Glass controls and overlay boundary', () => {
  it.each([
    '<input />',
    '<select />',
    '<textarea />',
    '<dialog />',
    '<input data-child={<input type="file" />} />',
    '<input type={"file"} />',
  ])('rejects raw controls outside the kit: %s', async (control) => {
    expect(
      (await lint(`export const Control = () => ${control};`, appConsumer)).messages.filter(
        isControl
      )
    ).toHaveLength(1);
  });

  it.each(['Overlay', 'OverlayBackdrop', 'OverlayCenter'])(
    'restricts %s to the UI layer',
    async (name) => {
      const source = `export { ${name} } from 'folds';`;
      expect((await lint(source, appConsumer)).messages.filter(isOverlay)).toHaveLength(1);
      expect((await lint(source, 'src/app/ui/Layer.tsx')).messages).toEqual([]);
      expect((await lint(source, 'src/app/example/Layer.test.tsx')).messages).toEqual([]);
    }
  );

  it.each([
    ['<input type="file" />', appConsumer],
    ['<textarea />', 'src/app/ui/kit/Control.tsx'],
    ['<input />', 'src/app/example/FormConsumer.test.tsx'],
  ])('allows %s in %s', async (control, filePath) => {
    expect((await lint(`export const Control = () => ${control};`, filePath)).messages).toEqual([]);
  });

  it('composes new control restrictions with existing physical-side and desktop bridge restrictions', async () => {
    const source = `export const Probe = () => <input style={{ paddingLeft: window['mindroomDesktop'] ? 2 : 0 }} />;`;
    const messages = (await lint(source, appConsumer)).messages;
    expect(messages.filter(isControl)).toHaveLength(1);
    expect(messages.some(({ message }) => message.includes('right-to-left languages'))).toBe(true);
    expect(
      messages.some(
        ({ ruleId, message }) =>
          ruleId === 'no-restricted-syntax' && message.includes('desktopBridge')
      )
    ).toBe(true);
    const jsx = (await lint(source, appConsumer.replace(/tsx$/, 'jsx'))).messages;
    expect(jsx.filter(isControl)).toHaveLength(1);
    expect(
      jsx.some(
        ({ ruleId, message }) =>
          ruleId === 'no-restricted-syntax' && message.includes('desktopBridge')
      )
    ).toBe(true);
  });

  const assertException = async (file: string, isViolation: typeof isOverlay) => {
    const source = readFileSync(join(root, file), 'utf8');
    expect((await lint(source, file)).messages.filter(isViolation)).toEqual([]);
    const withoutExemption = join(dirname(file), `unlisted-${basename(file)}`);
    expect((await lint(source, withoutExemption)).messages.some(isViolation)).toBe(true);
  };
  it.each(LEGACY_RAW_CONTROL_FILES)(
    'keeps a raw control exception only while it is needed: %s',
    (file) => assertException(file, isControl)
  );
  it.each(LEGACY_FOLDS_OVERLAY_FILES)(
    'keeps an overlay exception only while it is needed: %s',
    (file) => assertException(file, isOverlay)
  );
});
