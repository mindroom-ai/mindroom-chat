import { config } from 'folds';
import { createClient, Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withCssRules } from '../../test/utils/cssRules';
import type { PendingUploadSend } from './pendingUploadSend';
import { PendingSubmissionPane } from './PendingSubmissionPane';
import * as css from './PendingSubmissionPane.css';
import * as uploadCss from './upload/UploadBoard.css';

const client = createClient({ baseUrl: 'https://example.org' });
const pending: PendingUploadSend = {
  room: new Room('!room:example.org', client, '@viewer:example.org'),
  caption: 'Example caption',
  items: [],
  cancellable: true,
  active: () => true,
  admit: () => true,
  cancel: vi.fn(),
  finish: vi.fn(),
  replace: vi.fn(),
};

let tree: ReactTestRenderer;
afterEach(() => act(() => tree?.unmount()));

describe('PendingSubmissionPane', () => {
  it.each([false, true])(
    'puts the glass on the row and scrolls only its body (inline: %s)',
    (inline) => {
      act(() => {
        tree = create(<PendingSubmissionPane pending={pending} inline={inline} />);
      });
      const row = tree.root.findByType('section');
      expect(row.props).toMatchObject({ 'data-pending-submission': 'row' });
      expect(row.props.className).toBe(
        [
          css.Pane,
          css.RowPane,
          uploadCss.UploadBoard,
          ...(inline ? [uploadCss.UploadBoardInline] : []),
        ].join(' ')
      );
      expect(row.findByProps({ className: css.RowStatus }).findAllByType('button')).toHaveLength(1);
      expect(
        row.findByProps({ className: `${css.ScrollableBody} ${css.Row}` }).findAllByType('button')
      ).toHaveLength(0);
    }
  );

  it.each([false, true])('keeps Cancel outside the pane scrollport (docked: %s)', (docked) => {
    const cancel = vi.fn();
    act(() => {
      tree = create(
        <PendingSubmissionPane pending={{ ...pending, cancel }} back={vi.fn()} docked={docked} />
      );
    });
    const pane = tree.root.findByType('section');
    expect(pane.props['data-pending-submission']).toBe('pane');
    expect(pane.props.className).toBe(`${css.Pane} ${docked ? css.DockedPane : css.FullPane}`);
    const body = pane.findByProps({
      className: docked ? css.ScrollableBody : `${css.ScrollableBody} ${css.FullPaneBody}`,
    });
    expect(body.findAllByType('button')).toHaveLength(0);
    const footer = pane.findByProps({
      className: docked ? css.PaneFooter : `${css.PaneFooter} ${css.FullPaneFooter}`,
    });
    act(() => {
      footer.findByType('button').props.onClick();
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('gives only the full-height footer bottom safe-area padding', async () => {
    await withCssRules(async (rules) => {
      const { FullPaneFooter, PaneFooter } = await import('./PendingSubmissionPane.css');
      expect(rules.find((rule) => rule.selector === FullPaneFooter)?.rule).toEqual({
        paddingBlockEnd: `max(${config.space.S300}, env(safe-area-inset-bottom, 0px))`,
      });
      expect(
        rules.find((rule) => rule.selector === PaneFooter)?.rule?.paddingBlockEnd
      ).toBeUndefined();
    });
  });
});
