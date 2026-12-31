import type { RecallQuery } from '../search/recallIndex';
import type { CommandPaletteSource, ExecutableCommandPaletteItem } from './commandPaletteItems';
import {
  getCommandPaletteSectionLimit,
  getCommandPaletteSectionOrder,
} from './commandPaletteQuery';
import {
  commandPaletteSearchConfig,
  EXACT_SPACE_COMMAND_SCORE,
  matchCommandPaletteSection,
  type CommandPaletteMarks,
  type CommandPaletteMatch,
} from './commandPaletteSearch';
import { MATCH_SCORE } from '../lib/fuzzyMatch';
import type {
  CommandPaletteSectionId,
  CommandPaletteTab,
  CommandPaletteUserItem,
  PaletteThreadOrigin,
} from './commandPaletteTypes';

type LocalSectionId = Exclude<CommandPaletteSectionId, 'messages'>;

/** The rows of one section that the client finds on its own, with what to mark in each. */
export type CommandPaletteLocalSection = {
  id: LocalSectionId;
  items: ExecutableCommandPaletteItem[];
  /** The best phrase tier of a row's name, 0 without one. */
  phrase: number;
  /** By row ID. */
  marks: ReadonlyMap<string, CommandPaletteMarks>;
};

type Source = Pick<CommandPaletteSource, 'actions' | 'commands' | 'rooms' | 'threads' | 'getUsers'>;

export type PressedPaletteThread = { id: string; origin: PaletteThreadOrigin };

type SearchOptions = {
  source: Source;
  tab: CommandPaletteTab;
  query: RecallQuery;
  pressedThread?: PressedPaletteThread;
};

// The actions and the commands as the one list typed text searches, for as long as both lists
// keep their identity, so its search index is kept too.
const searchedActions = new WeakMap<
  Source['actions'],
  { commands: Source['commands']; all: Source['actions'] }
>();

const getSearchedActions = ({ actions, commands }: Source): Source['actions'] => {
  const cached = searchedActions.get(actions);
  if (cached?.commands === commands) return cached.all;
  const all = [...actions, ...commands];
  searchedActions.set(actions, { commands, all });
  return all;
};

const matchSection = (
  sectionId: LocalSectionId,
  { source, tab, query, pressedThread }: SearchOptions,
  representedDmRooms: ReadonlySet<string> = new Set()
): CommandPaletteMatch<ExecutableCommandPaletteItem>[] => {
  const limit = getCommandPaletteSectionLimit(sectionId, tab);
  const typed = query.text.length > 0;
  switch (sectionId) {
    case 'actions':
      return matchCommandPaletteSection({
        // Settings and the pages' choices only show for typed text, ranked with the actions.
        items: typed ? getSearchedActions(source) : source.actions,
        query,
        config: { ...commandPaletteSearchConfig.actions, limit },
      });
    case 'threads':
      return matchCommandPaletteSection({
        items: source.threads,
        historyFirst: tab === 'threads',
        // Don't let local deduplication evict a pressed Recall hit from its current group.
        excludedId: pressedThread?.origin === 'recall' ? pressedThread.id : undefined,
        reservedId: pressedThread?.origin === 'local' ? pressedThread.id : undefined,
        query,
        config: { ...commandPaletteSearchConfig.threads, limit },
      });
    case 'rooms': {
      const matches = matchCommandPaletteSection({
        // All's starter list is for switching rooms; spaces match by name or beside the word
        // Space, and Rooms lists them.
        items:
          tab === 'all' && !typed
            ? source.rooms.filter((item) => item.kind === 'room')
            : source.rooms,
        historyFirst: tab === 'rooms',
        query,
        config: { ...commandPaletteSearchConfig.rooms, limit: limit + representedDmRooms.size },
      });
      return matches
        .filter(({ item }) => !item.recentDirectRoom || !representedDmRooms.has(item.id))
        .slice(0, limit);
    }
    default: {
      const people = source.getUsers({
        exhaustive: typed,
        includeRelatedRooms: tab === 'users' || typed,
      });
      return matchCommandPaletteSection({
        items: representedDmRooms.size
          ? people.filter(
              ({ existingDmRoomId }) => !representedDmRooms.has(`room:${existingDmRoomId}`)
            )
          : people,
        query,
        config: { ...commandPaletteSearchConfig.users, limit },
      });
    }
  }
};

/**
 * How well a section's first row matches: an exact name, then an exact scoped command, then a
 * name that holds the typed phrase, then a word-start or initials match, then a substring or
 * typo, then an abbreviation. A section without rows comes last.
 */
const gradeOf = (matches: readonly CommandPaletteMatch<ExecutableCommandPaletteItem>[]): number => {
  const first = matches[0];
  if (!first) return -1;
  const { item, score, phrase } = first;
  // The localized All threads command takes precedence over a room or thread of that name.
  if (score >= MATCH_SCORE.exact) return item.id === 'go-threads' ? 5 : 4;
  if (item.kind === 'action' && item.spaceName && score === EXACT_SPACE_COMMAND_SCORE) return 3;
  if (phrase) return 2 + phrase / 10;
  if (score >= MATCH_SCORE.strong) return 2;
  return score >= MATCH_SCORE.close ? 1 : 0;
};

/**
 * The sections of `tab` that the client fills from what it holds, for `query`, in
 * the order shown. On All, typed text puts the section whose first row matches best first;
 * except for the exact All threads command, ties keep the order threads, rooms, people, actions.
 * Only local rows decide the order, so a section never moves when the server answers. Empty
 * sections are left out, except People for typed text, which the server's directory may still fill.
 */
export const getCommandPaletteLocalSections = (
  options: SearchOptions
): CommandPaletteLocalSection[] => {
  const { tab, query } = options;
  const typed = !!query.text;
  // Blank All leads with room history. Typed All keeps the People hit when both rows open
  // the same chat. Only matches that fit in the preferred section can displace the other row.
  const preferred = typed ? 'users' : 'rooms';
  const preferredMatches = tab === 'all' ? matchSection(preferred, options) : undefined;
  const representedDmRooms = new Set(
    preferredMatches?.flatMap(({ item }) => {
      if (item.kind === 'user' && item.existingDmRoomId) return [`room:${item.existingDmRoomId}`];
      if (item.kind === 'room' && item.recentDirectRoom) return [item.id];
      return [];
    })
  );
  const sections = getCommandPaletteSectionOrder(tab, typed)
    .filter((id): id is LocalSectionId => id !== 'messages')
    .map((id) => ({
      id,
      matches:
        (id === preferred ? preferredMatches : undefined) ??
        matchSection(id, options, representedDmRooms),
    }));
  if (tab === 'all' && typed) {
    // Array sort is stable: equal grades keep the order above.
    sections.sort((left, right) => gradeOf(right.matches) - gradeOf(left.matches));
  }
  return sections
    .filter(({ id, matches }) => matches.length > 0 || (id === 'users' && typed))
    .map(({ id, matches }) => ({
      id,
      items: matches.map(({ item }) => item),
      phrase: Math.max(0, ...matches.map(({ phrase = 0 }) => phrase)),
      marks: new Map(matches.map(({ item, marks }) => [item.id, marks])),
    }));
};

/**
 * People from several places (the local ones, then the server's) in the order of how well they
 * match the typed text. Equal matches keep the order given, so a local row stays above a server
 * one; people nothing here matches (the server found them its own way) follow in their order.
 */
export const rankCommandPalettePeople = <T extends CommandPaletteUserItem>(
  people: readonly T[],
  query: RecallQuery
): CommandPaletteMatch<T>[] =>
  matchCommandPaletteSection({
    items: people,
    query,
    config: { ...commandPaletteSearchConfig.users, limit: Number.POSITIVE_INFINITY },
    ordered: true,
  });
