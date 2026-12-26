import { Icon, Icons, config } from 'folds';
import { Provider, createStore, getDefaultStore } from 'jotai';
import { createClient, Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withCssRules } from '../../test/utils/cssRules';
import { bytesToSize } from '../lib/common';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { claimAttachmentBatch } from './roomInputAttachmentAccess';
import type { PendingUploadSend } from './pendingUploadSend';
import { PendingSubmissionPane } from './PendingSubmissionPane';
import * as css from './PendingSubmissionPane.css';
import { roomUploadAtomFamily } from './roomInputAttachmentState';
import * as uploadCss from './upload/UploadBoard.css';

const client = createClient({ baseUrl: 'https://example.org' });
const pending: PendingUploadSend = {
  room: new Room('!room:example.org', client, '@viewer:example.org'),
  caption: 'Example caption',
  batch: claimAttachmentBatch(getDefaultStore(), []),
  expectedCount: 0,
  cancellable: true,
  active: () => true,
  admit: () => true,
  cancel: vi.fn(),
  finish: vi.fn(),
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
          css.TextRowPane,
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

  it.each([false, true])(
    'keeps the status and actions outside the scrollport (docked: %s)',
    (docked) => {
      const back = vi.fn();
      const cancel = vi.fn();
      act(() => {
        tree = create(
          <ScreenSizeProvider value={ScreenSize.Mobile}>
            <PendingSubmissionPane pending={{ ...pending, cancel }} back={back} docked={docked} />
          </ScreenSizeProvider>
        );
      });
      const pane = tree.root.findByType('section');
      expect(pane.props['data-pending-submission']).toBe('pane');
      expect(pane.props.className).toBe(`${css.Pane} ${docked ? css.DockedPane : css.FullPane}`);
      const body = pane.findByProps({ className: css.ScrollableBody });
      expect(body.findAllByType('button')).toHaveLength(0);
      expect(body.findAllByProps({ role: 'status' })).toHaveLength(0);
      expect(pane.findAllByProps({ className: css.FullPaneCard })).toHaveLength(docked ? 0 : 1);
      expect(pane.findAllByType(PhoneBackButton)).toHaveLength(docked ? 0 : 1);
      const footer = pane.findByProps({ className: css.PaneFooter });
      act(() => {
        pane.findByProps({ 'aria-label': 'Back' }).findByType('button').props.onClick();
        footer.findByType('button').props.onClick();
      });
      expect(back).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it('labels the model wait and offers Cancel in the same row', async () => {
    const cancel = vi.fn();
    act(() => {
      tree = create(
        <PendingSubmissionPane pending={{ ...pending, waitsForModel: true, cancel }} />
      );
    });
    const row = tree.root.findByType('section');
    const status = row.findAllByType('span').find(({ props }) => props.role === 'status');
    expect(status?.children).toContain('Sending after model change…');
    await act(async () => row.findByType('button').props.onClick());
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('shows the original file preview and size, then marks its completed upload', () => {
    const store = createStore();
    const originalFile = new File(['image bytes'], 'handover.png', { type: 'image/png' });
    const file = new File(['encrypted bytes'], 'handover.png');
    act(() => {
      tree = create(
        <Provider store={store}>
          <PendingSubmissionPane
            pending={{
              ...pending,
              batch: claimAttachmentBatch(store, [
                { file, originalFile, encInfo: undefined, metadata: { markedAsSpoiler: false } },
              ]),
            }}
          />
        </Provider>
      );
    });
    const browserPreview = tree.root.findByType('img');
    expect(browserPreview.props).toMatchObject({ alt: '', src: expect.stringMatching(/^blob:/) });
    expect(
      tree.root
        .findAllByType('span')
        .some((span) => span.children.includes(bytesToSize(originalFile.size)))
    ).toBe(true);
    const hasCheck = () =>
      tree.root.findAllByType(Icon).some((icon) => icon.props.src === Icons.Check);
    expect(hasCheck()).toBe(false);
    act(() => store.set(roomUploadAtomFamily(file), { mxc: 'mxc://example.org/example' }));
    expect(hasCheck()).toBe(true);
  });

  it('applies bottom safe-area padding to the full-height stage', async () => {
    await withCssRules(async (rules) => {
      const { FullPaneStage } = await import('./PendingSubmissionPane.css');
      expect(rules.find((rule) => rule.selector === FullPaneStage)?.rule).toMatchObject({
        paddingBlockEnd: `max(${config.space.S400}, env(safe-area-inset-bottom, 0px))`,
      });
    });
  });
});
