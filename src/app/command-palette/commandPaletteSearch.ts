import { AGENT_USERNAME_PREFIX } from '../matrix/protocol/agentIdentity';
import {
  parseRecallQuery,
  PHRASE_TIER,
  recallTextTier,
  type RecallQuery,
} from '../search/recallIndex';
import {
  MATCH_SCORE,
  foldText,
  matchShortenedWord,
  matchWord,
  originalRanges,
  prepareText,
  startsWithUnspacedScript,
  type PreparedText,
  type TextRange,
} from '../lib/fuzzyMatch';
import type {
  CommandPaletteActionItem,
  CommandPaletteRoomItem,
  CommandPaletteThreadItem,
  CommandPaletteUserItem,
} from './commandPaletteTypes';

// Typed words a field holds together, in order, go above the same words found apart.
const PHRASE_DETAIL = 2;

/** A full scoped command scores below an exact ordinary name. */
export const EXACT_SPACE_COMMAND_SCORE = MATCH_SCORE.exact * 0.95;

type SearchableCommandPaletteItem = {
  id: string;
  boost?: number;
  sortRank?: number;
  recentVisitRank?: number;
};

/** One field a list is searched by. */
export type CommandPaletteSearchField<T> = {
  key: string;
  get: (item: T) => string | readonly string[] | undefined;
  /** The share of a match in this field that counts: 1 for what a row is called by. */
  weight: number;
  /** What a row is called by: it also matches by initials and by abbreviation. */
  name?: boolean;
  shortenedWords?: (item: T) => boolean;
  /**
   * What a row belongs to, such as its page: it matches a typed word only beside another word
   * that matches one of the row's other fields, so typing it alone does not list every such row.
   */
  context?: boolean;
  /**
   * A field matched only by its start, of at least this many letters or all of it: "spa" is
   * Space, "sp" and "pace" are not. Infinity allows only the complete field, which can match
   * the whole query without a separate command word.
   */
  shortest?: number;
};

export type CommandPaletteSearchConfig<T> = {
  fields: readonly CommandPaletteSearchField<T>[];
  limit: number;
  /** A typed word, folded, as the list's fields hold it; empty to leave the word out. */
  word?: (word: string) => string;
};

/** What matched in a row, by field key: ranges of the field's text as written. */
export type CommandPaletteMarks = Readonly<Record<string, readonly TextRange[]>>;

type MatchedRow<T> = { item: T; score: number; phrase?: number; shortened?: boolean };

/**
 * A row that matches typed text: the way it matches as a score (0 without text; the scores of
 * `MATCH_SCORE` say what a value means), and what to mark in it.
 */
export type CommandPaletteMatch<T> = MatchedRow<T> & { marks: CommandPaletteMarks };

type MatchCommandPaletteSectionOptions<T extends SearchableCommandPaletteItem> = {
  items: readonly T[];
  query: string | RecallQuery;
  config: CommandPaletteSearchConfig<T>;
  /**
   * The rows come in an order worth keeping (the server's people after the local ones): equal
   * matches keep it, rows nothing matches follow the others in it with score 0, and without text
   * it is the order.
   */
  ordered?: boolean;
  /** On an empty dedicated tab, show every remembered visit ahead of unvisited rows. */
  historyFirst?: boolean;
};

const userName = ({ isAgent, localpart }: CommandPaletteUserItem): string =>
  isAgent && localpart.toLowerCase().startsWith(AGENT_USERNAME_PREFIX)
    ? localpart.slice(AGENT_USERNAME_PREFIX.length)
    : localpart;

/** A typed word as people's fields hold it: without the `@` of an ID and MindRoom's agent prefix. */
const personWord = (word: string): string => {
  const bare = word.startsWith('@') ? word.slice(1) : word;
  return bare.startsWith(AGENT_USERNAME_PREFIX) && bare.length > AGENT_USERNAME_PREFIX.length
    ? bare.slice(AGENT_USERNAME_PREFIX.length)
    : bare;
};

export const commandPaletteSearchConfig = {
  actions: {
    fields: [
      // For a scoped destination, search the command words and the space name separately, so
      // the name is found in either order but on its own still finds the ordinary space row.
      {
        key: 'title',
        get: (item) => (item.spaceName ? undefined : item.title),
        weight: 1,
        name: true,
      },
      { key: 'keywords', get: (item) => item.keywords, weight: 0.7 },
      { key: 'spaceName', get: (item) => item.spaceName, weight: 1, name: true, context: true },
      // Exact command phrases beat a partial space name, without adding new fuzzy matches.
      {
        key: 'spaceCommand',
        get: ({ spaceName, title, keywords }) => {
          if (!spaceName) return undefined;
          // Translations can isolate the name. Match both the typed and the copied label.
          const visibleTitle = title.replace(/[\u2066-\u2069]/g, '');
          const suffix = visibleTitle.startsWith(`${spaceName} `)
            ? visibleTitle.slice(spaceName.length + 1)
            : '';
          return [
            title,
            ...(visibleTitle === title ? [] : [visibleTitle]),
            ...(startsWithUnspacedScript(suffix) ? [spaceName + suffix] : []),
            ...(keywords ?? []).flatMap((keyword) => [
              `${keyword} ${spaceName}`,
              `${spaceName} ${keyword}`,
            ]),
          ];
        },
        weight: EXACT_SPACE_COMMAND_SCORE / MATCH_SCORE.exact,
        shortest: Number.POSITIVE_INFINITY,
      },
      // Words like "in" are useful in the full label, but never find a destination on their own.
      {
        key: 'title',
        get: (item) => (item.spaceName ? item.title : undefined),
        weight: 0.5,
        context: true,
      },
      { key: 'description', get: (item) => item.description, weight: 0.5 },
      // A choice's page or "Settings": "theme dracula" finds the theme, "theme" only the page.
      { key: 'tag', get: (item) => item.tag, weight: 0.5, context: true },
    ],
    limit: 6,
  } satisfies CommandPaletteSearchConfig<CommandPaletteActionItem>,
  rooms: {
    fields: [
      { key: 'name', get: (item) => item.name, weight: 1, name: true },
      // Under a name's start, so a word of an alias never goes above a room named by the text.
      { key: 'canonicalAlias', get: (item) => item.canonicalAlias, weight: 0.7 },
      { key: 'topic', get: (item) => item.topic, weight: 0.5 },
      { key: 'parentNames', get: (item) => item.parentNames, weight: 0.5 },
      // "spa garden" finds the space named Garden, not the room of that name. Under every other
      // field, and only by its start, so the words a row holds win over its kind.
      { key: 'tag', get: (item) => item.tag, weight: 0.4, context: true, shortest: 3 },
    ],
    limit: 8,
    // The sign of an alias, so "#general" finds the room named General too.
    word: (word) => (word.startsWith('#') ? word.slice(1) : word),
  } satisfies CommandPaletteSearchConfig<CommandPaletteRoomItem>,
  users: {
    fields: [
      { key: 'displayName', get: (item) => item.displayName, weight: 1, name: true },
      // Ignore the legacy prefix when ranking a trusted agent's name.
      { key: 'userName', get: userName, weight: 0.8, name: true },
      {
        key: 'userId',
        get: (item) => (item.isAgent ? undefined : item.userId),
        weight: 0.5,
      },
      {
        key: 'agentId',
        get: (item) =>
          item.isAgent
            ? `@${userName(item)}${item.userId.slice(item.localpart.length + 1)}`
            : undefined,
        weight: 0.5,
      },
      { key: 'dmRoomName', get: (item) => item.dmRoomName, weight: 0.5 },
    ],
    limit: 6,
    word: personWord,
  } satisfies CommandPaletteSearchConfig<CommandPaletteUserItem>,
  threads: {
    fields: [
      {
        key: 'summaryText',
        get: (item) => item.summaryText,
        weight: 1,
        // Only real titles can match shortened words, and no summary takes initials.
        shortenedWords: (item) => !!item.hasTitle,
      },
      { key: 'tags', get: (item) => item.tags, weight: 0.7 },
      { key: 'roomName', get: (item) => item.roomName, weight: 0.5 },
      { key: 'participantNames', get: (item) => item.participantNames, weight: 0.5 },
    ],
    limit: 8,
  } satisfies CommandPaletteSearchConfig<CommandPaletteThreadItem>,
};

/** One text of a row, prepared for the matcher. */
type RowText = {
  key: string;
  weight: number;
  name: boolean;
  context: boolean;
  shortest: number;
  prepared: PreparedText;
  /** The text as written, for a field that is one text; a list's entries are not marked. */
  written?: string;
};

type Row<T> = { item: T; texts: RowText[]; shortened?: RowText };

// The prepared rows of a list, by the list and the fields it is searched by, for as long as the
// list keeps its identity.
const indexes = new WeakMap<object, WeakMap<object, Row<unknown>[]>>();

const prepareRows = <T>(
  items: readonly T[],
  fields: readonly CommandPaletteSearchField<T>[]
): Row<T>[] =>
  items.map((item) => {
    const row: Row<T> = { item, texts: [] };
    const add = (field: CommandPaletteSearchField<T>, written: string, single: boolean) => {
      if (!written) return;
      const text: RowText = {
        key: field.key,
        weight: field.weight,
        name: !!field.name,
        context: !!field.context,
        shortest: field.shortest ?? 0,
        prepared: prepareText(written),
        written: single ? written : undefined,
      };
      row.texts.push(text);
      if (field.shortenedWords?.(item)) row.shortened = text;
    };
    fields.forEach((field) => {
      const value = field.get(item);
      if (typeof value === 'string') add(field, value, true);
      else value?.forEach((entry) => add(field, entry, false));
    });
    return row;
  });

const getRows = <T>(
  items: readonly T[],
  fields: readonly CommandPaletteSearchField<T>[]
): Row<T>[] => {
  let byFields = indexes.get(items);
  if (!byFields) {
    byFields = new WeakMap();
    indexes.set(items, byFields);
  }
  const cached = byFields.get(fields);
  if (cached) return cached as Row<T>[];
  const rows = prepareRows(items, fields);
  byFields.set(fields, rows);
  return rows;
};

/** What a typed word, or the typed text as a whole, matched best: where, and how well. */
type Found = { text: RowText; score: number; detail: number; ranges: readonly TextRange[] };

const findBest = (word: string, texts: readonly RowText[], own = false): Found | undefined => {
  let best: Found | undefined;
  for (const text of texts) {
    const { text: held } = text.prepared;
    const start = held.startsWith(word) && (word.length >= text.shortest || word === held);
    if ((!own || !text.context) && (!text.shortest || start)) {
      const match = matchWord(word, text.prepared, text.name);
      if (match) {
        const score = match.score * text.weight;
        const detail = match.detail * text.weight;
        if (!best || score > best.score || (score === best.score && detail > best.detail)) {
          best = { text, score, detail, ranges: match.ranges };
        }
      }
    }
  }
  return best;
};

type Scored<T> = MatchedRow<T> & { detail: number; found: Found[]; index: number };

const scoreRow = <T>(
  { item, texts, shortened }: Row<T>,
  index: number,
  words: readonly string[],
  phrase: string | undefined,
  readings: readonly RecallQuery[]
): Scored<T> | undefined => {
  const phraseMatch = (match: Found): Scored<T> => ({
    item,
    score: match.score,
    detail: match.detail + PHRASE_DETAIL,
    found: [match],
    index,
  });

  // A complete exact-only phrase is an anchor even if its localized words cannot match alone.
  if (phrase) {
    const exact = findBest(
      phrase,
      texts.filter(({ shortest }) => shortest === Number.POSITIVE_INFINITY),
      true
    );
    if (exact) return phraseMatch(exact);
  }
  const found: Found[] = [];
  let usedShortened = false;
  for (const [i, word] of words.entries()) {
    let best = findBest(word, texts);
    const reading = readings[i];
    if (!best && shortened && reading) {
      const match = matchShortenedWord(word, shortened.prepared, phrase ? 3 : 4);
      // Tier 1 holds only a part of a word that history search splits, such as `follow-up`.
      if (match && recallTextTier(reading, shortened.prepared.text, true) > 1) {
        usedShortened = true;
        best = { text: shortened, ...match };
      }
    }
    if (!best) return undefined;
    found.push(best);
  }
  if (found.every(({ text }) => text.context)) {
    // Every word matched only what the row belongs to: one of them has to match the row itself.
    let anchor: { at: number; found: Found } | undefined;
    words.forEach((word, at) => {
      const own = findBest(word, texts, true);
      if (own && (!anchor || own.score > anchor.found.score)) anchor = { at, found: own };
    });
    if (!anchor) return undefined;
    found[anchor.at] = anchor.found;
  }
  const mean = (part: (entry: Found) => number): number =>
    found.reduce((sum, entry) => sum + part(entry), 0) / found.length;
  const score = mean((entry) => entry.score);
  if (phrase && !usedShortened) {
    // The typed words together, in order, in one field.
    const whole = findBest(phrase, texts, true);
    if (whole && whole.score >= score) return phraseMatch(whole);
  }
  const detail = mean((entry) => entry.detail);
  return { item, score, detail, found, index, shortened: usedShortened };
};

const marksOf = (found: readonly Found[]): CommandPaletteMarks => {
  const folded = new Map<RowText, TextRange[]>();
  found.forEach(({ text, ranges }) => {
    if (text.written === undefined) return;
    folded.set(text, [...(folded.get(text) ?? []), ...ranges]);
  });
  const marks: Record<string, readonly TextRange[]> = {};
  folded.forEach((ranges, text) => {
    const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    marks[text.key] = originalRanges(text.written ?? '', sorted);
  });
  return marks;
};

const compareId = (left: string, right: string): number => left.localeCompare(right);

/** The typed text as the words the lists are searched by. */
const typedWords = (query: string, word: ((word: string) => string) | undefined): string[] =>
  foldText(query)
    .split(/\s+/)
    .map((typed) => (word ? word(typed) : typed))
    .filter(Boolean);

/**
 * The rows of a list that match typed text, best first, up to the list's limit. Every typed word
 * has to match one of a row's fields. As a last resort for an unquoted search, a thread title can
 * hold a shorter prefix of each word (at least three letters, or four for a single typed word).
 * A row's score is the mean of the ways its words match best, each weighted by its field, or the
 * way the typed text matches as a whole where a field holds it so. Whole literal phrases lead,
 * then ones whose last word is still being typed. Rows that need a shortened word go last. Ties
 * in each group are broken by boost, rank, match detail (the share of a word that was typed, the
 * words before it), then ID.
 * Without text: the rows by rank, boost and ID, with score 0 and no marks. `ordered` changes
 * what equal rows, unmatched rows and no text do.
 */
export const matchCommandPaletteSection = <T extends SearchableCommandPaletteItem>({
  items,
  query,
  config,
  ordered = false,
  historyFirst = false,
}: MatchCommandPaletteSectionOptions<T>): CommandPaletteMatch<T>[] => {
  const literal = typeof query === 'string' ? parseRecallQuery(query) : query;
  const words = typedWords(literal.text.replace(/["“”]/gu, ''), config.word);
  const unmarked = (item: T): CommandPaletteMatch<T> => ({ item, score: 0, marks: {} });

  if (words.length === 0) {
    if (ordered) return items.slice(0, config.limit).map(unmarked);
    return [...items]
      .sort(
        (left, right) =>
          (historyFirst
            ? (left.recentVisitRank ?? Number.MAX_SAFE_INTEGER) -
              (right.recentVisitRank ?? Number.MAX_SAFE_INTEGER)
            : 0) ||
          (right.sortRank ?? 0) - (left.sortRank ?? 0) ||
          (right.boost ?? 0) - (left.boost ?? 0) ||
          compareId(left.id, right.id)
      )
      .slice(0, config.limit)
      .map(unmarked);
  }

  const phrase = words.length > 1 ? words.join(' ') : undefined;
  const readings = literal.strict ? [] : words.map((word) => parseRecallQuery(word));
  const phraseQuery = literal.strict ? { ...literal, required: [] } : literal;
  // Only what a row is called by leads, so a room's name does not lift every thread in it.
  const phraseTier = ({ context, weight, written, prepared }: RowText) => {
    if (!literal.whole || context || weight !== 1) return 0;
    const tier = recallTextTier(phraseQuery, written ?? prepared.text);
    return tier >= PHRASE_TIER ? tier : 0;
  };
  const scored: Scored<T>[] = [];
  const unmatched: T[] = [];
  getRows(items, config.fields).forEach((row, index) => {
    if (
      literal.strict &&
      !row.texts.some(({ written, prepared }) => recallTextTier(literal, written ?? prepared.text))
    )
      return;
    const result = scoreRow(row, index, words, phrase, readings);
    // History search ranks a title that holds the whole words (tier 3 and up) above a shortened one,
    // so it lists that title.
    const title = result?.shortened && row.shortened;
    const historyLeads =
      title && recallTextTier(literal, title.written ?? title.prepared.text, true) > 2;
    if (result && !historyLeads) {
      result.phrase = result.shortened ? 0 : Math.max(...row.texts.map(phraseTier));
      scored.push(result);
    } else if (ordered) unmatched.push(row.item);
  });

  return scored
    .sort(
      (left, right) =>
        Number(!!left.shortened) - Number(!!right.shortened) ||
        (right.phrase ?? 0) - (left.phrase ?? 0) ||
        right.score - left.score ||
        (right.item.boost ?? 0) - (left.item.boost ?? 0) ||
        (right.item.sortRank ?? 0) - (left.item.sortRank ?? 0) ||
        right.detail - left.detail ||
        (ordered ? left.index - right.index : compareId(left.item.id, right.item.id))
    )
    .slice(0, config.limit)
    .map<CommandPaletteMatch<T>>(({ item, score, found, phrase, shortened }) => ({
      item,
      score,
      marks: marksOf(found),
      phrase,
      shortened,
    }))
    .concat(unmatched.map(unmarked))
    .slice(0, config.limit);
};
