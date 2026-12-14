import { ClientEvent, MatrixEvent, type Relations, type Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { ImageUsage } from '../../emoji/custom/types';
import { ImagePack } from '../../emoji/custom/ImagePack';
import { loadEmojiData } from '../../emoji/emojiData';
import { AuthenticatedImage } from '../../avatars/AuthenticatedImage';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import { MessageQuickReactions, MessageToolbarQuickReactions } from './MessageReactionActions';

const imagePacks = vi.hoisted(() => ({ useRelevantImagePacks: vi.fn() }));
const mx = vi.hoisted(() => ({
  getAccountData: vi.fn(),
  getUserId: () => '@alice:example.org',
  getHomeserverUrl: () => 'https://example.org',
  getAccessToken: () => 'test-token',
  mxcUrlToHttp: () => parrotDownload,
  on: vi.fn(),
  off: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('../../matrix/mediaUrl', { spy: true });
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

const parrotMxc = 'mxc://example.org/parrot';
const parrotDownload = 'https://example.org/_matrix/client/v1/media/download/example.org/parrot';
const parrotPack = new ImagePack(
  '@alice:example.org',
  { images: { 'party-parrot': { url: parrotMxc } } },
  undefined
);

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('lazy-loads the original custom emoji to preserve animation and reacts with its mxc URL', async () => {
  mx.getAccountData.mockReturnValue(
    new MatrixEvent({
      type: 'io.element.recent_emoji',
      content: {
        recent_emoji: [
          [parrotMxc, 2],
          ['😀', 1],
        ],
      },
    })
  );
  imagePacks.useRelevantImagePacks.mockReturnValue([parrotPack]);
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
  expect(image.props.loading).toBe('lazy');
  expect(image.props.src).toBe(parrotDownload);
  expect(mxcUrlToHttp).toHaveBeenCalledExactlyOnceWith(mx, parrotMxc, true);
  expect(unicode!.findAllByProps({ children: '😀' })).not.toHaveLength(0);

  await act(() => custom!.props.onClick());

  expect(onReaction).toHaveBeenCalledWith(parrotMxc, 'party-parrot');
});

it.each([undefined, false])(
  'does not fetch omitted quick reactions (reading fit: %s)',
  async (readingFit) => {
    mx.getAccountData.mockReturnValue(
      new MatrixEvent({
        type: 'io.element.recent_emoji',
        content: { recent_emoji: [[parrotMxc, 5]] },
      })
    );
    imagePacks.useRelevantImagePacks.mockReturnValue([parrotPack]);
    // Without a controlling service worker, an eager authenticated image fetches in the renderer.
    vi.stubGlobal('navigator', { serviceWorker: {} });
    const fetchMedia = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMedia);
    const observe = vi.fn();
    let report!: (entries: Pick<IntersectionObserverEntry, 'isIntersecting'>[]) => void;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof report) {
          report = callback;
        }
        observe = observe;
        disconnect() {}
      }
    );
    const rowRef = { current: { getBoundingClientRect: () => ({ width: 419 }) } as HTMLElement };
    const strip = { closest: () => ({ parentElement: {} }) };
    const sentinel = {};
    await act(async () => {
      renderer = create(
        <MessageToolbarQuickReactions
          rowRef={rowRef}
          imagePackRooms={[]}
          onReaction={vi.fn()}
          readingFit={readingFit}
        />,
        {
          createNodeMock: ({ type }) =>
            type === 'div' ? strip : type === 'span' ? sentinel : null,
        }
      );
    });

    if (readingFit === false) {
      expect(renderer!.root.findAllByType(AuthenticatedImage)).toHaveLength(0);
      expect(observe).not.toHaveBeenCalled();
    } else {
      expect(renderer!.root.findByType('div').props.hidden).toBe(true);
      expect(renderer!.root.findByType(AuthenticatedImage).props.loading).toBe('lazy');
      expect(observe).toHaveBeenCalledExactlyOnceWith(sentinel);
      act(() => report([{ isIntersecting: false }]));
    }
    expect(renderer!.root.findAllByType('img')).toHaveLength(0);
    expect(fetchMedia).not.toHaveBeenCalled();
  }
);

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

it.each([
  { key: '❤️', existing: '❤', pressed: true },
  { key: '❤', existing: '❤️', pressed: true },
  { key: '👍🏻', existing: '👍🏽', pressed: false },
  { key: parrotMxc, existing: `${parrotMxc}\uFE0F`, pressed: false },
])(
  'uses the matching annotation when clicking $key with an existing $existing',
  async ({ key, existing, pressed }) => {
    mx.getAccountData.mockReturnValue(
      new MatrixEvent({ type: 'io.element.recent_emoji', content: { recent_emoji: [[key, 5]] } })
    );
    imagePacks.useRelevantImagePacks.mockReturnValue([parrotPack]);
    const own = new MatrixEvent({ event_id: '$own', sender: mx.getUserId() });
    const relations = {
      on: vi.fn(),
      removeListener: vi.fn(),
      getSortedAnnotationsByKey: () => [[existing, new Set([own])]],
    } as unknown as Relations;
    const onReaction = vi.fn();
    const rowRef = { current: { getBoundingClientRect: () => ({ width: 500 }) } as HTMLElement };
    const toolbar = { getBoundingClientRect: () => ({ width: 280 }) };
    const strip = { hidden: true, closest: () => ({ parentElement: toolbar }) };
    vi.stubGlobal('getComputedStyle', () => ({ insetInlineEnd: '16px' }));
    await act(async () => {
      renderer = create(
        <MessageToolbarQuickReactions
          rowRef={rowRef}
          imagePackRooms={[]}
          relations={relations}
          onReaction={onReaction}
        />,
        { createNodeMock: ({ type }) => (type === 'div' ? strip : null) }
      );
    });

    const button = renderer!.root.findAllByType('button')[0]!;
    expect(button.props['aria-pressed']).toBe(pressed);
    await act(() => button.props.onClick());
    expect(onReaction).toHaveBeenCalledExactlyOnceWith(
      pressed ? existing : key,
      key === parrotMxc ? 'party-parrot' : undefined
    );
  }
);

it('freezes quick reaction keys while open, tracks own reactions and hides the whole strip when narrow', async () => {
  await loadEmojiData();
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
  expect(keys()).toEqual(['👍', '❤️', '😂']);
  expect(hidden()).toBe(false);
  expect(buttons()[0]!.props).toMatchObject({ 'aria-pressed': false });
  expect(buttons()[0]!.props.role).toBeUndefined();
  await act(() => buttons()[0]!.props.onClick());
  expect(react).toHaveBeenCalledExactlyOnceWith('👍', undefined);

  const rerank = mx.on.mock.calls.find(([event]) => event === ClientEvent.AccountData)?.[1] as (
    event: MatrixEvent
  ) => void;
  const sync = history('🎉');
  mx.getAccountData.mockReturnValue(sync);
  act(() => rerank(sync));
  expect(keys()).toEqual(['👍', '❤️', '😂']);

  mine.add(new MatrixEvent({ event_id: '$mine', sender: mx.getUserId() }));
  const repaint = listeners.mock.calls.find(
    ([event]) => event === RelationsEvent.Add
  )?.[1] as () => void;
  act(repaint);
  expect(buttons()[0]!.props['aria-pressed']).toBe(true);
  await act(() => buttons()[0]!.props.onClick());
  expect(react).toHaveBeenLastCalledWith('👍️', undefined);
  width = 419;
  act(resize);
  expect(hidden()).toBe(true);
  width = 420;
  act(resize);
  expect(hidden()).toBe(false);
  expect(keys()).toEqual(['👍', '❤️', '😂']);

  act(() => renderer!.unmount());
  act(mount);
  expect(keys()).toEqual(['🎉', '👍', '❤️']);
});
