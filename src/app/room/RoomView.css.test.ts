import { describe, expect, it, vi } from 'vitest';
import { withCssRules } from '../../test/utils/cssRules';

vi.unmock('../ui/styles/RoomOverlay.css');

describe('the dock styles', () => {
  it('let listed jobs span the line, beside a typing strip that holds the keyboard', async () => {
    await withCssRules(async (rules) => {
      await import('./RoomView.css');
      const { Bar, Listed } = await import('../background-jobs/BackgroundJobsBar.css');
      const { TypingStrip } = await import('../timeline/typing/RoomViewTyping.css');
      const { DockBars } = await import('../ui/styles/RoomOverlay.css');
      const ruleFor = (selector: string) => rules.find((css) => css.selector === selector)?.rule;
      // Over the strip, which keeps its place in the line.
      expect(ruleFor(`${Listed} > ${Bar}`)).toEqual({
        position: 'absolute',
        insetInline: 0,
        zIndex: 1,
      });
      // Beside it while it holds the keyboard, so its focused button is not covered.
      expect(
        ruleFor(`${DockBars}:has(> ${TypingStrip}:focus-within) > ${Listed} > ${Bar}`)
      ).toEqual({ position: 'relative' });
    });
  });

  it('keeps annotated time when compact typing shares the folded jobs row', async () => {
    await withCssRules(async (rules) => {
      await import('./RoomView.css');
      const { Elapsed, Folded, Status, Title } =
        await import('../background-jobs/BackgroundJobsBar.css');
      const { InlineTyping } = await import('../background-jobs/InlineTyping.css');
      const { TypingStrip } = await import('../timeline/typing/RoomViewTyping.css');
      const { DockBars } = await import('../ui/styles/RoomOverlay.css');
      const { compactJumpArea } = await import('../ui/styles/roomArea.css');
      const ruleFor = (selector: string) => rules.find((css) => css.selector === selector)?.rule;
      const compactOnly = { '@container': { [compactJumpArea]: { display: 'none' } } };
      expect(ruleFor(`${DockBars}:has([data-jobs-bar]) > ${TypingStrip}`)).toEqual(compactOnly);
      const inlineFolded = `${Folded}:has(> ${InlineTyping})`;
      expect(ruleFor(`${inlineFolded}:not([data-job-annotated-time]) > ${Elapsed}`)).toEqual(
        compactOnly
      );
      expect(ruleFor(`${inlineFolded}[data-job-annotated-time]`)).toMatchObject({
        '@container': { [compactJumpArea]: { gridTemplateColumns: expect.any(String) } },
      });
      expect(ruleFor(`${Status}:has(> ${InlineTyping}) ${Title}`)).toEqual(compactOnly);
      expect(ruleFor(InlineTyping)).toMatchObject({
        display: 'none',
        '@container': {
          [compactJumpArea]: {
            display: 'flex',
            selectors: { '&[data-typing-count]': { flex: 'none', minInlineSize: 'min-content' } },
          },
        },
      });
    });
  });

  it('shares the dock with standalone Jump to Latest and keeps touch targets separated', async () => {
    await withCssRules(async (rules) => {
      const { config } = await import('folds');
      const { RoomArea } = await import('./RoomView.css');
      const { JumpToLatestFloat } = await import('../timeline/RoomTimeline.css');
      const { Following } = await import('../timeline/RoomViewFollowing.css');
      const { DockBars, DockRow, jumpLane } = await import('../ui/styles/RoomOverlay.css');
      const { compactJumpArea, roomArea } = await import('../ui/styles/roomArea.css');
      const ruleFor = (selector: string) => rules.find((css) => css.selector === selector)?.rule;

      expect(compactJumpArea).toBe(`${roomArea} ((width < 37.5rem) or (height <= 240px))`);

      const sharedDock = `${RoomArea}:has(${JumpToLatestFloat}[data-jump-to-latest]):not(:has([data-jobs-bar], [data-approvals-bar]))`;
      expect(ruleFor(`${sharedDock} ${DockRow}`)).toEqual({
        vars: { [jumpLane]: '11rem' },
        display: 'grid',
        gridTemplateColumns: `minmax(0, 1fr) ${jumpLane} minmax(0, 1fr)`,
        alignItems: 'end',
        columnGap: config.space.S300,
        '@container': {
          [compactJumpArea]: {
            vars: { [jumpLane]: 'max(44px, 2rem)' },
            '@media': {
              '(pointer: coarse)': { columnGap: `max(${config.space.S300}, calc(22px - 0.75rem))` },
            },
          },
        },
      });
      expect(ruleFor(`${sharedDock} ${DockBars}`)).toEqual({
        gridColumn: '1',
        minWidth: 0,
      });
      expect(ruleFor(`${sharedDock} ${Following}`)).toEqual({
        gridColumn: '3',
        justifySelf: 'end',
        maxInlineSize: '100%',
        marginInlineStart: 0,
      });
      const eitherFloat = `${RoomArea}:has([data-jump-to-latest]):not(:has([data-jobs-bar], [data-approvals-bar]))`;
      expect(ruleFor(`${eitherFloat} ${DockRow}`)).toBeUndefined();
    });
  });

  it('moves both the lane and the standalone float to inline-end in compact areas without visible Following', async () => {
    await withCssRules(async (rules) => {
      const { config } = await import('folds');
      const { RoomArea } = await import('./RoomView.css');
      const { CollapsibleStickyFooter } = await import('../timeline/CollapsibleMessage.css');
      const { JumpToLatestFloat } = await import('../timeline/RoomTimeline.css');
      const { Following } = await import('../timeline/RoomViewFollowing.css');
      const { DockRow, composerGutter, footerInset, jumpInset, jumpLane } =
        await import('../ui/styles/RoomOverlay.css');
      const { compactJumpArea } = await import('../ui/styles/roomArea.css');
      const { shortViewport } = await import('../ui/styles/shortViewport');
      const ruleFor = (selector: string) => rules.find((css) => css.selector === selector)?.rule;

      expect(ruleFor(Following)).toMatchObject({
        '@media': { [shortViewport]: { display: 'none' } },
      });
      const columns = { gridTemplateColumns: `minmax(0, 1fr) ${jumpLane}` };
      const float = {
        insetInlineStart: 'auto',
        insetInlineEnd: composerGutter,
        marginInline: 0,
        inlineSize: 'max(44px, 2rem)',
        justifyContent: 'center',
      };
      const gap = config.space.S200;
      const sticky = {
        bottom: `max(${footerInset} + ${gap}, ${jumpInset} + ${float.inlineSize} + ${gap} * 2)`,
      };
      const sharedDock = `${RoomArea}:has(${JumpToLatestFloat}[data-jump-to-latest]):not(:has([data-jobs-bar], [data-approvals-bar]))`;
      const absent = `${sharedDock}:not(:has([data-room-following]))`;
      expect(ruleFor(`${absent} ${DockRow}`)).toEqual({
        '@container': { [compactJumpArea]: columns },
      });
      expect(ruleFor(`${absent} ${JumpToLatestFloat}`)).toEqual({
        '@container': { [compactJumpArea]: float },
      });
      expect(ruleFor(`${absent} ${CollapsibleStickyFooter}`)).toEqual({
        '@container': { [compactJumpArea]: sticky },
      });

      const hidden = `${sharedDock}:has([data-room-following])`;
      expect(ruleFor(`${hidden} ${DockRow}`)).toEqual({
        '@container': { [compactJumpArea]: { '@media': { [shortViewport]: columns } } },
      });
      expect(ruleFor(`${hidden} ${JumpToLatestFloat}`)).toEqual({
        '@container': { [compactJumpArea]: { '@media': { [shortViewport]: float } } },
      });
      expect(ruleFor(`${hidden} ${CollapsibleStickyFooter}`)).toEqual({
        '@container': { [compactJumpArea]: { '@media': { [shortViewport]: sticky } } },
      });
    });
  });

  it('keeps Jump to Latest above a full-width jobs or approvals bar', async () => {
    await withCssRules(async (rules) => {
      const { config } = await import('folds');
      const { RoomArea } = await import('./RoomView.css');
      const { DockRow, footerInset } = await import('../ui/styles/RoomOverlay.css');
      const ruleFor = (selector: string) => rules.find((css) => css.selector === selector)?.rule;
      const blockedDock = `${RoomArea}:has([data-jobs-bar], [data-approvals-bar])`;
      expect(ruleFor(`${blockedDock} ${DockRow}`)).toBeUndefined();
      expect(ruleFor(`${blockedDock} [data-jump-to-latest]`)).toEqual({
        bottom: `calc(${footerInset} + ${config.space.S400})`,
        maxWidth: `calc(100% - ${config.space.S400} * 2)`,
      });
    });
  });
});
