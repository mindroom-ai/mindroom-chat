import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { syntaxOnlyEslint } from '../../test/syntaxOnlyEslint';

const eslint = syntaxOnlyEslint(fileURLToPath(new URL('../../../', import.meta.url)));
const composer = 'composer/upload/UploadBoard.css.ts';
const lintSyntax = async (source: string, path = composer) => {
  const [result] = await eslint.lintText(source, { filePath: `src/app/${path}` });
  expect(result?.fatalErrorCount).toBe(0);
  return result?.messages.filter(({ ruleId }) => ruleId === 'no-restricted-syntax');
};
const radiusStyle = (radius: string) => `export const styles = { borderRadius: ${radius} };`;

describe('Quiet Glass conversation-bar styles', () => {
  beforeAll(async () => {
    await eslint.calculateConfigForFile(`src/app/${composer}`);
  }, 30_000);

  it.each([
    [composer, 'config.radii.R400'],
    ['editor/Editor.css.ts', 'radii.R400'],
    ['timeline/typing/RoomViewTyping.css.ts', 'config.radii["R400"]'],
    ['background-jobs/BackgroundJobsBar.css.ts', 'radii["R400"]'],
    ['approvals/ThreadApprovals.css.ts', 'config.radii.R400'],
    ['calls/transcription/MeetingCaptureStatus.css.ts', 'config["radii"].R400'],
    ['threads/ThreadContextBanner.css.ts', 'config["radii"]["R400"]'],
    ['room/RoomViewHeader.css.ts', 'config.radii.R400'],
    ['room/RoomViewHeaderLayout.css.ts', 'radii.R400'],
  ])('rejects %s using %s instead of a role', async (path, radius) => {
    const folds = "import { config } from 'folds'; const { radii } = config;";
    expect(await lintSyntax(`${folds}\n${radiusStyle(radius)}`, path)).toEqual([
      expect.objectContaining({ severity: 2, message: expect.stringContaining('corner.composer') }),
    ]);
  });

  it('allows semantic roles, pills, and round shapes', async () => {
    expect(
      await lintSyntax(`export const styles = [
        { borderRadius: corner.composer }, { borderRadius: corner.control },
        { borderRadius: config.radii.Pill }, { borderRadius: radii['Round'] },
      ];`)
    ).toEqual([]);
  });

  it.each(['calls/transcription/CallRow.css.ts', 'composer/RoomInput.tsx'])(
    'leaves unrelated uses outside the scoped style files alone: %s',
    async (path) => {
      expect(await lintSyntax(radiusStyle('config.radii.R400'), path)).toEqual([]);
    }
  );

  it('still checks logical CSS sides and desktop bridge access in the scoped files', async () => {
    expect(
      await lintSyntax(
        `export const styles = { left: 0 };\nexport const bridge = window['mindroomDesktop'];`
      )
    ).toEqual([
      expect.objectContaining({ message: expect.stringContaining('insetInlineStart') }),
      expect.objectContaining({ message: expect.stringContaining('desktopBridge') }),
    ]);
  });
});
