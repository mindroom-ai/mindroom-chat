import { ClientEvent, MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountDataEvent } from '../matrix/types/accountData';

// A loaded machine can take seconds to load a lazy module's code.
const LOAD_WAIT = { timeout: 60_000, interval: 20 };
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// Every test starts from fresh modules, without the emoji data, as the app starts.
beforeEach(() => {
  vi.resetModules();
});

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.doUnmock('./emoji');
});

const clientWithRecent = (recentEmoji: Array<[string, number]>) =>
  ({
    getAccountData: () =>
      new MatrixEvent({ type: 'io.element.recent_emoji', content: { recent_emoji: recentEmoji } }),
    on: () => undefined,
    off: () => undefined,
  }) as unknown as MatrixClient;

it('gives recent emoji as their text at once and names them once the data it asks for loads', async () => {
  const { useRecentEmoji } = await import('./useRecentEmoji');
  const { getEmojiData } = await import('./emojiData');
  const client = clientWithRecent([
    ['😀', 2],
    ['not an emoji', 1],
  ]);
  const seen: unknown[][] = [];
  function Probe() {
    seen.push(useRecentEmoji(client));
    return null;
  }

  act(() => {
    renderer = create(<Probe />);
  });
  expect(seen[0]).toEqual([{ unicode: '😀' }, { unicode: 'not an emoji' }]);

  await act(async () => {
    await vi.waitFor(() => expect(getEmojiData()).toBeDefined(), LOAD_WAIT);
  });
  // Named now, and text the data does not know is gone.
  expect(seen.at(-1)).toEqual([expect.objectContaining({ unicode: '😀', label: 'grinning face' })]);
});

it('has the data at once when the emoji board chunk loaded it', async () => {
  const { getEmojiData } = await import('./emojiData');
  expect(getEmojiData()).toBeUndefined();

  const emoji = await import('./emoji');

  expect(getEmojiData()?.getEmojiByUnicode('😀')).toBe(emoji.getEmojiByUnicode('😀'));
});

it('loads the data again after a failed load', async () => {
  vi.doMock('./emoji', () => {
    throw new Error('offline');
  });
  const { loadEmojiData, getEmojiData } = await import('./emojiData');
  await expect(loadEmojiData()).rejects.toThrow();

  vi.doUnmock('./emoji');
  await expect(loadEmojiData()).resolves.toHaveProperty('emojis');
  expect(getEmojiData()?.emojis.length).toBeGreaterThan(1000);
});

it('follows both account data formats and uses canonical Unicode once emoji data loads', async () => {
  const { useRecentEmoji } = await import('./useRecentEmoji');
  const { getEmojiData } = await import('./emojiData');
  const events = new Map<string, MatrixEvent>();
  const on = vi.fn();
  const off = vi.fn();
  const mx = {
    on,
    off,
    getAccountData: (type: string) => events.get(type),
  } as unknown as MatrixClient;
  let seen: ReturnType<typeof useRecentEmoji> = [];
  function Probe() {
    seen = useRecentEmoji(mx);
    return null;
  }
  act(() => {
    renderer = create(<Probe />);
  });
  const handle = on.mock.calls.find(([type]) => type === ClientEvent.AccountData)?.[1] as (
    event: MatrixEvent
  ) => void;
  const sync = (type: AccountDataEvent, entries: unknown[]) => {
    const event = new MatrixEvent({ type, content: { recent_emoji: entries } });
    events.set(type, event);
    act(() => handle(event));
  };
  sync(AccountDataEvent.RecentEmoji, [{ emoji: '👍️', total: 5 }]);
  expect(seen).toEqual([{ unicode: '👍️' }]);
  sync(AccountDataEvent.ElementRecentEmoji, [['❤', 5]]);
  expect(seen).toEqual([{ unicode: '❤' }, { unicode: '👍️' }]);

  await act(async () => {
    await vi.waitFor(() => expect(getEmojiData()).toBeDefined(), LOAD_WAIT);
  });
  expect(seen).toEqual([
    expect.objectContaining({ unicode: '❤️', label: 'red heart' }),
    expect.objectContaining({ unicode: '👍', label: 'thumbs up' }),
  ]);
  act(() => renderer!.unmount());
  renderer = undefined;
  expect(off).toHaveBeenCalledWith(ClientEvent.AccountData, handle);
});
