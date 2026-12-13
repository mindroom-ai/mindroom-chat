import type { MatrixClient } from 'matrix-js-sdk';
import { AccountDataEvent } from '../matrix/types/accountData';
import { getAccountData } from '../matrix/room';
import type { ImagePack, PackImageReader } from './custom/ImagePack';
import type { IEmoji } from './emoji';
import { emojiPresentationKey } from './emojiKey';
import type { SkinTone } from './skinTone';

type ElementEntry = [string, number];
type RecentEntry = { emoji: string; total: number; rank: number; order: number };

/** A Unicode emoji before the emoji data has loaded: only its text, without a name. */
export type UnnamedEmoji = Pick<IEmoji, 'unicode'>;

/** A recently used emoji: a Unicode one, named or not yet, or a custom one. */
export type RecentEmoji = IEmoji | UnnamedEmoji | PackImageReader;

/** Whether a recent emoji is a Unicode one the emoji data knows. */
export const isNamedEmoji = (emoji: RecentEmoji): emoji is IEmoji => 'shortcodes' in emoji;

/** How many emoji the list keeps. */
const MAX_RECENT_EMOJI = 100;

const isCustomKey = (key: string): boolean => key.startsWith('mxc://');
const entryKey = (key: string): string => (isCustomKey(key) ? key : emojiPresentationKey(key));
const compareRecency = (a: RecentEntry, b: RecentEntry): number =>
  a.rank - b.rank || a.order - b.order;

const readRecentEmoji = (mx: MatrixClient, includeStandard = true): RecentEntry[] => {
  const merged = new Map<string, RecentEntry>();
  const merge = (emoji: unknown, total: unknown, rank: number): boolean => {
    if (
      typeof emoji !== 'string' ||
      !emoji ||
      typeof total !== 'number' ||
      !Number.isFinite(total) ||
      total < 0
    )
      return false;
    const key = entryKey(emoji);
    const previous = merged.get(key);
    // Keep the first spelling and order, taking the best rank and not double-counting uses.
    if (previous) {
      previous.total = Math.max(previous.total, total);
      previous.rank = Math.min(previous.rank, rank);
    } else {
      merged.set(key, { emoji, total, rank, order: merged.size });
    }
    return true;
  };
  const read = (type: AccountDataEvent): unknown[] => {
    const entries: unknown = getAccountData(mx, type)?.getContent().recent_emoji;
    return Array.isArray(entries) ? entries : [];
  };
  // Rank valid entries within each source so a full history cannot crowd out the other source.
  let rank = 0;
  for (const entry of read(AccountDataEvent.ElementRecentEmoji)) {
    if (Array.isArray(entry) && merge(entry[0], entry[1], rank)) rank += 1;
  }
  if (includeStandard) {
    rank = 0;
    for (const entry of read(AccountDataEvent.RecentEmoji)) {
      if (
        entry &&
        typeof entry === 'object' &&
        'emoji' in entry &&
        'total' in entry &&
        merge(entry.emoji, entry.total, rank)
      )
        rank += 1;
    }
  }
  return [...merged.values()].sort(compareRecency);
};

/** Frecency-ranked emoji. Unresolved entries are skipped before applying the limit. */
export const resolveRecentEmoji = <T>(
  mx: MatrixClient,
  lookUp: (unicode: string) => T | undefined,
  imagePacks: ImagePack[] = [],
  limit?: number
): Array<T | PackImageReader> => {
  const customByUrl = new Map<string, PackImageReader>();
  imagePacks.forEach((pack) =>
    pack.images.collection.forEach((image) => {
      if (!customByUrl.has(image.url)) customByUrl.set(image.url, image);
    })
  );
  const recent = readRecentEmoji(mx)
    .map((entry) => ({
      ...entry,
      score: entry.total / (entry.total + 3) / (1 + entry.rank / 4),
    }))
    .sort((a, b) => b.score - a.score || compareRecency(a, b))
    .flatMap(({ emoji: key }): Array<T | PackImageReader> => {
      const emoji = isCustomKey(key) ? customByUrl.get(key) : lookUp(key);
      return emoji ? [emoji] : [];
    });
  return limit === undefined ? recent : recent.slice(0, limit);
};

const QUICK_REACTION_DEFAULTS = ['👍', '❤️', '😂'] as const;
const baseEmoji = (unicode: string): string =>
  emojiPresentationKey(unicode).replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '');

/** Fill three quick slots without replacing ranked emoji or repeating a default's base. */
export const withQuickReactionDefaults = (ranked: RecentEmoji[], tone: SkinTone): RecentEmoji[] => {
  const items = ranked.slice(0, QUICK_REACTION_DEFAULTS.length);
  const bases = new Set(
    items.flatMap((emoji) => ('unicode' in emoji ? [baseEmoji(emoji.unicode)] : []))
  );
  for (const unicode of QUICK_REACTION_DEFAULTS) {
    if (items.length === QUICK_REACTION_DEFAULTS.length) break;
    if (bases.has(baseEmoji(unicode))) continue;
    // Only the thumbs-up has tone variants. Apply it even before the emoji data loads.
    items.push({
      unicode: unicode === '👍' && tone ? unicode + String.fromCodePoint(0x1f3fa + tone) : unicode,
    });
  }
  return items;
};

const pendingWrites = new WeakMap<MatrixClient, Promise<void>>();

/** Records a use in MRU order, waiting for the SDK's sync echo before reading for the next write. */
export const addRecentEmoji = (mx: MatrixClient, emoji: string): Promise<void> => {
  const write = (pendingWrites.get(mx) ?? Promise.resolve())
    .then(async () => {
      const key = entryKey(emoji);
      const count = readRecentEmoji(mx).find((entry) => entryKey(entry.emoji) === key)?.total ?? 0;
      const used: ElementEntry = [emoji, count + 1];
      // Keep unrelated standard entries from displacing Element's own history.
      const remaining = readRecentEmoji(mx, false)
        .filter((entry) => entryKey(entry.emoji) !== key)
        .map((entry): ElementEntry => [entry.emoji, entry.total]);
      const next = [used, ...remaining].slice(0, MAX_RECENT_EMOJI);
      await mx.setAccountData(
        AccountDataEvent.ElementRecentEmoji as never,
        { recent_emoji: next } as never
      );
    })
    .catch(() => undefined);
  pendingWrites.set(mx, write);
  return write;
};
