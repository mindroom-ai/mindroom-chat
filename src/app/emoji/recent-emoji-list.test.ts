import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ImagePack } from './custom/ImagePack';
import { emojis, getEmojiByUnicode } from './emoji';
import { AccountDataEvent } from '../matrix/types/accountData';
import { addRecentEmoji, resolveRecentEmoji, withQuickReactionDefaults } from './recent-emoji-list';

const elementType = AccountDataEvent.ElementRecentEmoji;
const standardType = AccountDataEvent.RecentEmoji;
const clientWithRecent = (element: unknown, standard?: unknown) => {
  const events = new Map<string, MatrixEvent>();
  const update = async (type: string, content: { recent_emoji: unknown }) => {
    events.set(type, new MatrixEvent({ type, content }));
  };
  void update(elementType, { recent_emoji: element });
  void update(standardType, { recent_emoji: standard });
  const setAccountData = vi.fn(update);
  const client = { getAccountData: (type: string) => events.get(type), setAccountData };
  return { mx: client as unknown as MatrixClient, setAccountData };
};
const recentClient = (entries: Array<[string, number]>) => clientWithRecent(entries).mx;
const elementHistory = (length: number): Array<[string, number]> =>
  emojis.slice(0, length).map(({ unicode }) => [unicode, 1]);

const pack = new ImagePack(
  '@alice:example.org',
  { images: { 'party-parrot': { url: 'mxc://example.org/parrot' } } },
  undefined
);
const parrot = pack.images.collection.get('party-parrot');
const unicodeEmoji = (unicode: string) => emojis.find((emoji) => emoji.unicode === unicode);

describe('resolveRecentEmoji', () => {
  it('lets frequency outweigh a small difference in recency', () => {
    const recent = resolveRecentEmoji(
      recentClient([
        ['😀', 1],
        ['😂', 3],
      ]),
      getEmojiByUnicode
    );

    expect(recent).toEqual([unicodeEmoji('😂'), unicodeEmoji('😀')]);
  });

  it('finds a custom emoji by its mxc URL in the packs', () => {
    const recent = resolveRecentEmoji(
      recentClient([
        ['😀', 1],
        ['mxc://example.org/parrot', 2],
      ]),
      getEmojiByUnicode,
      [pack]
    );

    expect(recent).toEqual([parrot, unicodeEmoji('😀')]);
    expect(recent[0]).toBe(parrot);
  });

  it('drops a custom emoji no pack has', () => {
    expect(
      resolveRecentEmoji(recentClient([['mxc://example.org/gone', 5]]), getEmojiByUnicode, [pack])
    ).toEqual([]);
  });

  it('applies the limit after dropping what no pack has', () => {
    const recent = resolveRecentEmoji(
      recentClient([
        ['mxc://example.org/gone', 9],
        ['mxc://example.org/parrot', 5],
        ['😀', 1],
      ]),
      getEmojiByUnicode,
      [pack],
      2
    );

    expect(recent).toEqual([parrot, unicodeEmoji('😀')]);
  });
});

it('uses saturated counts and breaks ties by MRU index', () => {
  const mx = recentClient([
    ['👍', 12],
    ['😂', 1_000],
    ['❤️', 100_000],
  ]);
  expect(resolveRecentEmoji(mx, (key) => key)).toEqual(['👍', '😂', '❤️']);
  // .4 at index 0 and .5/1.25 at index 1.
  expect(
    resolveRecentEmoji(
      recentClient([
        ['👍', 2],
        ['😂', 3],
      ]),
      (key) => key
    )
  ).toEqual(['👍', '😂']);
});

it('merges formats by maximum count, keeping exact keys and distinct tones', async () => {
  const { mx, setAccountData } = clientWithRecent(
    [
      ['👍️', 2],
      ['mxc://example.org/parrot', 1],
      ['👍🏽', 3],
    ],
    [
      { emoji: 'bad', total: -2 },
      { emoji: '👍', total: 5 },
      { emoji: '😂', total: 2 },
      { emoji: '👍🏻', total: 1 },
      { emoji: '👍🏽', total: 4 },
    ]
  );
  const resolve = () => resolveRecentEmoji(mx, (key) => key, [pack]);
  expect(resolve()).toEqual(['👍️', '👍🏽', '😂', parrot, '👍🏻']);
  // Only the used emoji takes its merged count. The rest stays in Element's MRU order.
  await addRecentEmoji(mx, '👍');
  expect(setAccountData).toHaveBeenCalledExactlyOnceWith(elementType, {
    recent_emoji: [
      ['👍', 6],
      ['mxc://example.org/parrot', 1],
      ['👍🏽', 3],
    ],
  });
});

it('ranks a standard-only emoji first but preserves the full Element history until it is used', async () => {
  const element = elementHistory(100);
  const [head, ...rest] = element;
  const [used, initialTotal] = head!;
  const standardCount = 100_000;
  const standard = emojis
    .slice(-100)
    .map(({ unicode }) => ({ emoji: unicode, total: standardCount }));
  const standardOnly = standard[0]!.emoji;
  const { mx, setAccountData } = clientWithRecent(element, standard);
  const top = () => resolveRecentEmoji(mx, (key) => key, [], 1);
  expect(top()).toEqual([standardOnly]);

  const repeatedUses = 9;
  for (let uses = 1; uses <= repeatedUses; uses += 1) {
    await addRecentEmoji(mx, used);
    expect(setAccountData).toHaveBeenNthCalledWith(uses, elementType, {
      recent_emoji: [[used, initialTotal + uses], ...rest],
    });
  }
  expect(top()).toEqual([standardOnly]);

  await addRecentEmoji(mx, standardOnly);
  expect(setAccountData).toHaveBeenNthCalledWith(repeatedUses + 1, elementType, {
    recent_emoji: [
      [standardOnly, standardCount + 1],
      [used, initialTotal + repeatedUses],
      ...rest.slice(0, -1),
    ],
  });
});

it('uses the fresher standard rank for an emoji that is stale in Element', () => {
  const { mx } = clientWithRecent([...elementHistory(50), ['❤', 1]], [{ emoji: '❤️', total: 2 }]);
  expect(resolveRecentEmoji(mx, (key) => key, [], 1)).toEqual(['❤']);
});

it('queues increments behind the previous sync echo and continues after a failed write', async () => {
  const { mx, setAccountData } = clientWithRecent([['👍', 1]]);
  let receiveEcho!: () => void;
  const echo = new Promise<void>((resolve) => {
    receiveEcho = resolve;
  });
  const update = setAccountData.getMockImplementation()!;
  setAccountData
    .mockImplementationOnce(async (type, content) => {
      await echo;
      await update(type, content);
    })
    .mockRejectedValueOnce(new Error('offline'));
  const writes = [addRecentEmoji(mx, '👍'), addRecentEmoji(mx, '👍'), addRecentEmoji(mx, '👍')];
  await Promise.resolve();
  expect(setAccountData).toHaveBeenCalledOnce();
  receiveEcho();
  await Promise.all(writes);
  expect(setAccountData.mock.calls.map(([, content]) => content.recent_emoji)).toEqual([
    [['👍', 2]],
    [['👍', 3]],
    [['👍', 3]],
  ]);
});

it('backfills with the device tone and skips defaults whose bases are already ranked', () => {
  expect(withQuickReactionDefaults([], 4)).toEqual([
    { unicode: '👍🏾' },
    { unicode: '❤️' },
    { unicode: '😂' },
  ]);
  expect(withQuickReactionDefaults([{ unicode: '👍🏻' }, { unicode: '❤' }], 4)).toEqual([
    { unicode: '👍🏻' },
    { unicode: '❤' },
    { unicode: '😂' },
  ]);
});
