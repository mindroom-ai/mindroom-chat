import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { syntaxOnlyEslint } from '../src/test/syntaxOnlyEslint';

const eslint = syntaxOnlyEslint(fileURLToPath(new URL('../', import.meta.url)));
const COMPOSER_STYLE = 'src/app/composer/NewComposer.css.ts';
const RESTRICTION = 'no-restricted-syntax';

const restrictions = async (source: string, filePath = COMPOSER_STYLE) => {
  const [result] = await eslint.lintText(source, { filePath });
  expect(result?.fatalErrorCount).toBe(0);
  return (result?.messages ?? []).filter((message) => message.ruleId === RESTRICTION);
};

const radius = (expression: string) => `export const probe = { borderRadius: ${expression} };`;

describe('Quiet Glass conversation corners', () => {
  beforeAll(async () => {
    await eslint.calculateConfigForFile(COMPOSER_STYLE);
  }, 30_000);

  it.each([
    [COMPOSER_STYLE, 'config.radii.R400'],
    ['src/app/composer/nested/NewPanel.css.ts', 'radii.R400'],
    ['src/app/editor/NewEditor.css.ts', 'radii.R400'],
    ['src/app/room/NewStrip.css.ts', 'config.radii.R400'],
    ['src/app/calls/transcription/NewMeetingStatus.css.ts', 'radii.R400'],
    ['src/app/approvals/NewApprovalStrip.css.ts', 'config.radii.R400'],
    ['src/app/timeline/typing/NewTypingStrip.css.ts', 'radii.R400'],
    ['src/app/threads/ThreadContextBanner.css.ts', 'config.radii.R400'],
    ['src/app/threads/nested/NewThreadStrip.css.ts', 'radii.R400'],
  ])('rejects raw R400 in %s: %s', async (filePath, expression) => {
    expect(await restrictions(radius(expression), filePath)).toEqual([
      expect.objectContaining({ severity: 2, message: expect.stringContaining('styles/corners') }),
    ]);
  });

  it.each(['corner.composer', 'config.radii.Pill', 'radii.Round', 'radii.R300'])(
    'allows %s in a composer style',
    async (expression) => {
      expect(await restrictions(radius(expression))).toEqual([]);
    }
  );

  it.each([
    'src/app/threads/overview/CompactRoomView.css.ts',
    'src/app/calls/CallPanel.css.ts',
    'src/app/composer/Example.ts',
  ])('does not restrict raw R400 outside the targeted style files: %s', async (filePath) => {
    expect(await restrictions(radius('config.radii.R400'), filePath)).toEqual([]);
  });

  it('leaves composer test styles out of both style restrictions', async () => {
    expect(
      await restrictions(
        'export const probe = { left: 0, borderRadius: config.radii.R400 };',
        'src/app/composer/__tests__/Example.css.ts'
      )
    ).toEqual([]);
  });

  it('keeps the existing logical-side and desktop-bridge restrictions', async () => {
    const messages = await restrictions(
      'export const physical = { left: 0 };\nexport const { mindroomDesktop } = globalThis;'
    );
    expect(messages.map(({ message }) => message)).toEqual([
      expect.stringContaining('use insetInlineStart'),
      expect.stringContaining('Use desktopBridge'),
    ]);
  });
});
