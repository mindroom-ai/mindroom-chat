import { ClientEvent, MatrixEvent, type Relations, type Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { ImageUsage } from '../../emoji/custom/types';
import { ImagePack } from '../../emoji/custom/ImagePack';
import { RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import { MessageQuickReactions, MessageToolbarQuickReactions } from './MessageReactionActions';

const imagePacks = vi.hoisted(() => ({ useRelevantImagePacks: vi.fn() }));
const mx = vi.hoisted(() => ({
  getAccountData: vi.fn(),
  getUserId: () => '@alice:example.org',
  getHomeserverUrl: () => 'https://example.org',
  mxcUrlToHttp: vi.fn(
    () => 'https://example.org/_matrix/client/v1/media/download/example.org/parrot'
  ),
  on: vi.fn(),
  off: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../emoji/useImagePacks', () => imagePacks);
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => true,
}));
vi.mock('../styles.css', () => ({
  MessageToolbarQuickReactionStrip: 'quick-strip',
  MessageQuickReaction: 'quick-reaction',
  MessageQuickReactionGlyph: 'quick-glyph',
  MessageQuickReactionImage: 'quick-image',
  MessageToolbarButton: 'toolbar-button',
  MessageToolbarQuickReaction: 'toolbar-quick-reaction',
}));
vi.mock('./ReactionViewer', () => ({ ReactionsDialog: () => null }));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('offers a recent custom emoji as its image and reacts with its mxc URL', async () => {
  mx.getAccountData.mockReturnValue(
    new MatrixEvent({
      type: 'io.element.recent_emoji',
      content: {
        recent_emoji: [
          ['mxc://example.org/parrot', 2],
          ['😀', 1],
        ],
      },
    })
  );
  imagePacks.useRelevantImagePacks.mockReturnValue([
    new ImagePack(
      '@alice:example.org',
      { images: { 'party-parrot': { url: 'mxc://example.org/parrot' } } },
      undefined
    ),
  ]);
  const rooms = [{ roomId: '!room:example.org' }] as unknown as Room[];
  const onReaction = vi.fn();

  act(() => {
    renderer = create(<MessageQuickReactions imagePackRooms={rooms} onReaction={onReaction} />);
  });

  expect(imagePacks.useRelevantImagePacks).toHaveBeenCalledWith(ImageUsage.Emoticon, rooms);
  const [custom, unicode] = renderer!.root.findAllByType('button');
  expect(custom!.props['aria-label']).toBe('party-parrot');
  expect(renderer!.root.findAllByProps({ label: 'party-parrot' })).not.toHaveLength(0);
  const image = custom!.findByType('img');
  expect(image.props.alt).toBe('party-parrot');
  expect(image.props.src).toBe(
    'https://example.org/_matrix/client/v1/media/download/example.org/parrot'
  );
  // The authenticated media URL.
  expect(mx.mxcUrlToHttp).toHaveBeenCalledWith(
    'mxc://example.org/parrot',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true
  );
  expect(unicode!.findAllByProps({ children: '😀' })).not.toHaveLength(0);

  await act(() => custom!.props.onClick());

  expect(onReaction).toHaveBeenCalledWith('mxc://example.org/parrot', 'party-parrot');
});

it('appends an Add Reaction button to the quick-reaction strip when onAddReaction is provided', async () => {
  mx.getAccountData.mockReturnValue(
    new MatrixEvent({
      type: 'io.element.recent_emoji',
      content: {
        recent_emoji: [
          ['😀', 2],
          ['🎉', 1],
        ],
      },
    })
  );
  imagePacks.useRelevantImagePacks.mockReturnValue([]);
  const onAddReaction = vi.fn();

  act(() => {
    renderer = create(
      <MessageQuickReactions
        imagePackRooms={[]}
        onReaction={vi.fn()}
        onAddReaction={onAddReaction}
      />
    );
  });

  const buttons = renderer!.root.findAllByType('button');
  expect(buttons).toHaveLength(3);
  const addButton = buttons[2]!;
  expect(addButton.props.role).toBe('menuitem');
  expect(addButton.props['aria-label']).toBe('Add Reaction');
  expect(addButton.props.title).toBe('Add Reaction');

  await act(() => addButton.props.onClick());
  expect(onAddReaction).toHaveBeenCalledTimes(1);
});

it('falls back to a MenuEntry when recent emojis are empty and onAddReaction is provided', async () => {
  mx.getAccountData.mockReturnValue(undefined);
  imagePacks.useRelevantImagePacks.mockReturnValue([]);
  const onAddReaction = vi.fn();

  act(() => {
    renderer = create(<MessageQuickReactions imagePackRooms={[]} onReaction={vi.fn()} />);
  });
  expect(renderer!.toJSON()).toBeNull();

  act(() => {
    renderer!.update(
      <MessageQuickReactions
        imagePackRooms={[]}
        onReaction={vi.fn()}
        onAddReaction={onAddReaction}
      />
    );
  });

  const buttons = renderer!.root.findAllByType('button');
  expect(buttons).toHaveLength(1);
  expect(
    buttons[0]!.findAllByType('span').some((span) => span.children.join('') === 'Add Reaction')
  ).toBe(true);

  await act(() => buttons[0]!.props.onClick());
  expect(onAddReaction).toHaveBeenCalledTimes(1);
});

it('freezes quick reaction keys while open, tracks own reactions and hides the whole strip when narrow', async () => {
  const history = (key: string) =>
    new MatrixEvent({
      type: 'io.element.recent_emoji',
      content: { recent_emoji: [[key, 5]] },
    });
  mx.getAccountData.mockReturnValue(history('👍️'));
  imagePacks.useRelevantImagePacks.mockReturnValue([]);
  let width = 500;
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  const rowRef = { current: { getBoundingClientRect: () => ({ width }) } as HTMLElement };
  const toolbar = { getBoundingClientRect: () => ({ width: 280 }) };
  const strip = { hidden: false, closest: () => ({ parentElement: toolbar }) };
  vi.stubGlobal('getComputedStyle', () => ({ insetInlineEnd: '16px' }));
  const mine = new Set<MatrixEvent>();
  const listeners = vi.fn();
  const relations = {
    on: listeners,
    removeListener: vi.fn(),
    getSortedAnnotationsByKey: () => [['👍️', mine]],
  } as unknown as Relations;
  const react = vi.fn();
  const view = (
    <MessageToolbarQuickReactions
      rowRef={rowRef}
      imagePackRooms={[]}
      onReaction={react}
      relations={relations}
    />
  );
  const mount = () => {
    renderer = create(view, {
      createNodeMock: (element) =>
        (element.props as { className?: string }).className === 'quick-strip' ? strip : null,
    });
  };
  await act(async () => mount());
  const hidden = () => renderer!.root.findByType('div').props.hidden;
  const buttons = () => renderer!.root.findAllByType('button');
  const keys = () => buttons().map((button) => button.findByType('span').children.join(''));
  expect(keys()).toEqual(['👍️', '❤️', '😂']);
  expect(hidden()).toBe(false);
  expect(buttons()[0]!.props).toMatchObject({ 'aria-pressed': false });
  expect(buttons()[0]!.props.role).toBeUndefined();
  await act(() => buttons()[0]!.props.onClick());
  expect(react).toHaveBeenCalledWith('👍️', undefined);

  const rerank = mx.on.mock.calls.find(([event]) => event === ClientEvent.AccountData)?.[1] as (
    event: MatrixEvent
  ) => void;
  const sync = history('🎉');
  mx.getAccountData.mockReturnValue(sync);
  act(() => rerank(sync));
  expect(keys()).toEqual(['👍️', '❤️', '😂']);

  mine.add(new MatrixEvent({ event_id: '$mine', sender: mx.getUserId() }));
  const repaint = listeners.mock.calls.find(
    ([event]) => event === RelationsEvent.Add
  )?.[1] as () => void;
  act(repaint);
  expect(buttons()[0]!.props['aria-pressed']).toBe(true);
  width = 419;
  act(resize);
  expect(hidden()).toBe(true);
  width = 420;
  act(resize);
  expect(hidden()).toBe(false);
  expect(keys()).toEqual(['👍️', '❤️', '😂']);

  act(() => renderer!.unmount());
  act(mount);
  expect(keys()).toEqual(['🎉', '👍', '❤️']);
});
