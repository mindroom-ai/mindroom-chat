import { sameTitleRevision, type ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { pickSearchThreadTitle } from '../search/searchResultOpenTarget';
import type { UseCommandPaletteRecall } from './useCommandPaletteRecall';
import {
  compareRecallWords,
  parseRecallQuery,
  PHRASE_TIER,
  recallTitleMatch,
  type RecallQuery,
} from '../search/recallIndex';
import { recallPlainText } from '../search/recallSources';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { type TFunction } from 'i18next';
import {
  KeyboardEventHandler,
  type RefObject,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useMemo,
  useState,
} from 'react';
import {
  getCommandPaletteSectionLimit,
  getCommandPaletteSectionOrder,
} from './commandPaletteQuery';
import type {
  CommandPaletteSource,
  ExecutableCommandPaletteItem,
  ExecutableCommandPaletteUserItem,
} from './commandPaletteItems';
import {
  getCommandPaletteLocalSections,
  rankCommandPalettePeople,
  type CommandPaletteLocalSection,
} from './commandPaletteResults';
import { countLeadingRecentVisits } from './commandPaletteRecentVisits';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';
import {
  CommandPaletteList,
  countPaletteMatches,
  getCommandPaletteOptionId,
  type CommandPaletteListSection,
} from './CommandPaletteList';
import * as css from './CommandPalette.css';
import { DialogCloseButton, SheetScrollArea } from '../ui/DialogChrome';
import { InlineScrollFade } from '../ui/inlineScrollFade.css';
import { TextField } from '../ui/kit/TextField';
import { useInlineScrollFade } from '../ui/useInlineScrollFade';
import {
  getCommandPaletteHighlightIndex,
  getCommandPaletteTabStep,
  getNextCommandPaletteTab,
  holdPaletteRows,
} from './commandPaletteNavigation';
import { getCommandPaletteShortcutLabel } from '../shortcuts/paletteShortcut';
import {
  COMMAND_PALETTE_TABS,
  type CommandPalettePageId,
  type CommandPaletteTab,
} from './commandPaletteTypes';
import {
  type CommandPaletteMessages,
  type UseCommandPaletteMessages,
  useSettledText,
} from './useCommandPaletteMessages';
import type { CommandPalettePeople, UseCommandPalettePeople } from './useCommandPalettePeople';

type CommandPaletteProps = {
  requestClose: () => void;
  source: CommandPaletteSource;
  /** Server message search: a hook, called on every render with the typed text. */
  useMessages: UseCommandPaletteMessages;
  useRecall?: UseCommandPaletteRecall;
  useRecallNotice?: (visible: boolean, focusField: () => void) => ReactNode;
  /** The server's user directory: a hook, called on every render with the typed text. */
  usePeople: UseCommandPalettePeople;
  /** The tab it opens on; it remembers no tab between openings. */
  initialTab?: CommandPaletteTab;
  initialQuery?: string;
  mobileSheet?: boolean;
};

const TAB_LABEL_KEYS = {
  all: 'commandPalette.all',
  rooms: 'commandPalette.sections.rooms',
  threads: 'commandPalette.sections.threads',
  users: 'commandPalette.people',
  messages: 'commandPalette.sections.messages',
  actions: 'commandPalette.sections.actions',
} as const satisfies Record<CommandPaletteTab, string>;

type Cursor = { id?: string; index: number; interacted?: boolean };
type Snapshot = {
  cursor: Cursor;
  orders: Partial<Record<'messages' | 'related' | 'threads', string[]>>;
  settled?: boolean;
  messagesFirst?: boolean;
};
const emptySnapshot: Snapshot = { cursor: { index: 0 }, orders: {} };
type OpenPage = { id: CommandPalettePageId; query: string; cursor: Cursor };
const PAGE_LIMIT = 50;

const phraseTier = ({ recallRank }: ExecutableCommandPaletteItem) =>
  recallRank && recallRank.tier >= PHRASE_TIER ? recallRank.tier : 0;
const isRelated = (item: ExecutableCommandPaletteItem) => item.related;
const compareHits = (a: ExecutableCommandPaletteItem, b: ExecutableCommandPaletteItem) =>
  a.recallRank && b.recallRank ? compareRecallWords(a.recallRank, b.recallRank) : 0;

const messageNotes = (
  messages: CommandPaletteMessages,
  query: RecallQuery,
  recall: ReturnType<UseCommandPaletteRecall>,
  count: number,
  nothingElse: boolean,
  t: TFunction
) => {
  if (!query.text) return [t('commandPalette.messageSearch.hint')];
  if (messages.status === 'error')
    return [t('mindroomUi.message-search.messageSearch.searchFailed')];
  const notes = [];
  if (nothingElse && !count && !recall?.busy)
    notes.push(
      query.strict
        ? t('commandPalette.messageSearch.noExact')
        : t('mindroomUi.message-search.messageSearch.noResultsFor', { term: query.text })
    );
  const note = recall?.note;
  if (note && (count < 3 || note === 'recall.offline' || note === 'recall.messageUnavailable'))
    notes.push(t(note));
  else if (messages.encryptedRooms) notes.push(t('commandPalette.messageSearch.encrypted'));
  return notes;
};

/** Rank directory people with local matches on People, or alone in All's trailing section. */
const buildPeopleSection = (
  local: CommandPaletteLocalSection,
  people: CommandPalettePeople,
  source: CommandPaletteSource,
  tab: CommandPaletteTab,
  query: RecallQuery,
  t: TFunction,
  separate: boolean
): CommandPaletteListSection | undefined => {
  let items = separate ? [] : local.items;
  let marks = separate ? undefined : local.marks;
  if (people.items.length > 0) {
    const listed = new Set(
      source.getUsers({ exhaustive: true, includeRelatedRooms: true }).map((user) => user.userId)
    );
    const found = people.items.filter((item) => !listed.has(item.userId));
    const localPeople = items.filter((item) => item.kind === 'user');
    const ranked = rankCommandPalettePeople(
      [...localPeople, ...found.filter((item) => !item.typedId)],
      query
    ).slice(0, getCommandPaletteSectionLimit('users', tab));
    items = [...ranked.map(({ item }) => item), ...found.filter((item) => item.typedId)];
    marks = new Map(ranked.map(({ item, marks: itemMarks }) => [item.id, itemMarks]));
  }
  const busy = !separate && people.status === 'loading';
  const trailingNotes =
    people.status === 'error'
      ? [{ id: 'people-error', text: t('commandPalette.peopleSearch.failed') }]
      : undefined;
  if (items.length === 0 && !busy && !trailingNotes) return undefined;
  const id = separate ? 'directory-users' : 'users';
  const title = t(separate ? 'commandPalette.peopleSearch.more' : TAB_LABEL_KEYS.users);
  return { id, title, items, marks, busy, trailingNotes };
};

/** Asking before a direct chat starts, then starting it; a failure can be retried. */
type ChatStart = {
  person: ExecutableCommandPaletteUserItem;
  state: 'asking' | 'starting' | 'failed';
};

/** The one row that asks whether to start the chat, which sends the person an invite. */
const buildStartChatSection = (
  { person, state }: ChatStart,
  t: TFunction
): CommandPaletteListSection => ({
  id: 'users',
  title: t(TAB_LABEL_KEYS.users),
  items: [
    {
      id: `start-chat:${person.userId}`,
      kind: 'start-chat',
      userId: person.userId,
      isAgent: person.isAgent,
      displayName: person.displayName,
      avatarUrl: person.avatarUrl,
    },
  ],
  busy: state === 'starting',
  trailingNotes:
    state === 'failed'
      ? [{ id: 'start-chat-error', text: t('featureUi.createChat.failed') }]
      : undefined,
});

const getSectionRecentVisits = (
  section: Pick<CommandPaletteLocalSection, 'id' | 'items'>,
  searchText: string,
  tab: CommandPaletteTab,
  t: TFunction
): CommandPaletteListSection['recentVisits'] => {
  if (searchText.length > 0 || (section.id !== 'threads' && section.id !== 'rooms')) {
    return undefined;
  }
  const count = countLeadingRecentVisits(section.items, tab !== 'all');
  if (count === 0) return undefined;
  return {
    count,
    recentLabel: t('commandPalette.recentVisits.recentlyOpened'),
    otherLabel: t(
      section.id === 'rooms'
        ? 'commandPalette.recentVisits.otherRooms'
        : 'commandPalette.recentVisits.otherThreads'
    ),
  };
};

const getResultCountLabel = (sections: readonly CommandPaletteListSection[], t: TFunction) => {
  const count = sections.reduce((total, section) => total + countPaletteMatches(section), 0);
  if (count === 0) return t('commandPalette.noResults');
  return t('commandPalette.resultCount', { count });
};

const directionOf = (element: unknown): 'ltr' | 'rtl' =>
  typeof Element !== 'undefined' &&
  element instanceof Element &&
  getComputedStyle(element).direction === 'rtl'
    ? 'rtl'
    : 'ltr';

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

type PaletteTabsProps = {
  listRef: RefObject<HTMLDivElement | null>;
  tab: CommandPaletteTab;
  tabId: (id: CommandPaletteTab) => string;
  panelId: string;
  onChoose: (tab: CommandPaletteTab) => void;
};

/**
 * The row of tabs. It leaves while a page is open, so each time it comes back it marks its
 * overflow again and scrolls the chosen tab into view.
 */
function PaletteTabs({ listRef, tab, tabId, panelId, onChoose }: PaletteTabsProps) {
  const { t } = useTranslation();
  useInlineScrollFade(listRef);

  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [listRef, tab]);

  return (
    <div
      ref={listRef}
      className={`${css.Tabs} ${InlineScrollFade}`}
      role="tablist"
      aria-label={t('commandPalette.tabsLabel')}
    >
      {COMMAND_PALETTE_TABS.map((id) => (
        // eslint-disable-next-line mindroom/no-raw-button -- The palette tab strip keeps search focus during pointer selection.
        <button
          type="button"
          key={id}
          id={tabId(id)}
          role="tab"
          className={css.Tab}
          aria-selected={tab === id}
          aria-controls={panelId}
          // The field keeps focus and moves between tabs with Tab and the arrows.
          tabIndex={-1}
          data-tab={id}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChoose(id)}
        >
          {t(TAB_LABEL_KEYS[id])}
        </button>
      ))}
    </div>
  );
}

const noRecall: UseCommandPaletteRecall = () => undefined;
const noRecallNotice = () => undefined;

export function CommandPalette({
  requestClose,
  source,
  useMessages,
  useRecall = noRecall,
  useRecallNotice = noRecallNotice,
  usePeople,
  initialTab = 'all',
  initialQuery = '',
  mobileSheet = false,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(initialQuery);
  const [tab, setTab] = useState<CommandPaletteTab>(initialTab);
  const [snapshot, setSnapshot] = useState(emptySnapshot);
  const [previous, setPrevious] = useState<{
    sections: CommandPaletteListSection[];
    revision?: string;
  }>();
  const { cursor } = snapshot;
  const [chatStart, setChatStart] = useState<ChatStart>();
  const [page, setPage] = useState<OpenPage>();
  // Set while a chat is being started, so a second Enter cannot start another.
  const startingRef = useRef(false);
  // True after the up or down arrow, until the person edits or moves the caret.
  const navigatingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const panelId = `${listId}-panel`;
  const tabId = (id: CommandPaletteTab) => `${listId}-tab-${id}`;
  const parsed = useMemo(() => parseRecallQuery(query), [query]);
  const searchText = parsed.text;
  const pageId = page?.id;
  const pageTitle = pageId ? source.pages[pageId].title : undefined;
  // A page lists only its own choices, so the server is not asked.
  const localRoomIds = useMemo(
    () => [...new Set(source.threads.map(({ roomId }) => roomId))],
    [source.threads]
  );
  const messages = useMessages(parsed, !page && (tab === 'all' || tab === 'messages'), {
    localRoomIds,
    pending: !!previous,
  });
  const paintRevision = messages.readPaintRevision?.();
  const recall = useRecall(
    parsed,
    !page && (tab === 'all' || tab === 'messages' || tab === 'threads'),
    tab === 'threads'
  );
  const recallNotice = useRecallNotice(
    !page && !chatStart && (tab === 'messages' || (tab === 'all' && !!searchText)),
    () => inputRef.current?.focus()
  );
  const people = usePeople(query, !page && !parsed.strict && (tab === 'all' || tab === 'users'));
  const waited = useSettledText(query, 600) === query;
  const settled = messages.status === 'done' || messages.status === 'error';
  const ready = waited || (settled && recall?.ready !== false);
  const complete = settled && ready;
  const frozen = snapshot.settled || complete;
  const localSections = useMemo(
    () => (pageId ? [] : getCommandPaletteLocalSections({ source, tab, query: parsed })),
    [pageId, source, tab, parsed]
  );
  const orders: Snapshot['orders'] = {};
  let ordersChanged = false;
  const hold = (
    id: keyof Snapshot['orders'],
    ranked: ExecutableCommandPaletteItem[],
    limit: number,
    grow = true
  ) => {
    const shown = snapshot.orders[id] ?? [];
    const rows = holdPaletteRows(
      shown,
      ranked,
      limit,
      (row) => (cursor.interacted ? 0 : phraseTier(row)),
      grow
    );
    const ids = rows.map((row) => row.id);
    orders[id] = ids;
    ordersChanged ||= ids.length !== shown.length || ids.some((key, i) => key !== shown[i]);
    return rows;
  };
  let messagesFirst = snapshot.messagesFirst;
  const resultSections = (): CommandPaletteListSection[] => {
    if (pageId) {
      const { title, items } = source.pages[pageId];
      const choices = matchCommandPaletteSection({
        items,
        query: parsed,
        config: { ...commandPaletteSearchConfig.actions, limit: PAGE_LIMIT },
      });
      if (choices.length === 0) return [];
      return [
        {
          id: 'actions',
          title,
          items: choices.map(({ item }) => item),
          marks: new Map(choices.map(({ item, marks }) => [item.id, marks])),
        },
      ];
    }
    const evidence = new Map<string, Set<ThreadSummaryInfo>>();
    const usable = (key: string, info?: ThreadSummaryInfo) =>
      messages.canUseTitle?.(key, info) ?? true;
    const addTitle = (info?: ThreadSummaryInfo, key?: string) => {
      if (!key) return;
      const versions = evidence.get(key) ?? new Set<ThreadSummaryInfo>();
      if (info && usable(key, info)) versions.add(info);
      evidence.set(key, versions);
    };
    const addRowTitle = (row: ExecutableCommandPaletteItem) => {
      if (isRelated(row)) return;
      if (row.kind === 'thread') addTitle(row.titleInfo, row.id);
      if (row.kind === 'message') addTitle(row.titleInfo, row.threadTitleKey);
    };
    recall?.items.forEach(addRowTitle);
    messages.titles?.forEach(addTitle);
    messages.titleRevisions?.forEach((infos, key) => infos.forEach((info) => addTitle(info, key)));
    // A fallback breadcrumb still participates, even when quick rows are filtered or capped.
    messages.items.forEach(({ threadTitleKey }) => addTitle(undefined, threadTitleKey));
    if (evidence.size) for (const row of source.threads) if (evidence.has(row.id)) addRowTitle(row);
    messages.items.forEach(addRowTitle);
    const displayTitles = new Map(
      Array.from(evidence, ([key, versions]) => [key, pickSearchThreadTitle(versions)])
    );
    const recallRows = (recall?.items ?? []).flatMap<ExecutableCommandPaletteItem>((row) => {
      if (row.kind !== 'thread' || row.related) return [row];
      if (!usable(row.id)) return [];
      if (!row.titleInfo) return [row];
      const latest = displayTitles.get(row.id);
      if (!displayTitles.has(row.id) || sameTitleRevision(latest, row.titleInfo)) return [row];
      const server = messages.titles?.get(row.id);
      const rank = row.recallRank;
      // Breadcrumb evidence can invalidate an older claim, but cannot open a title result.
      if (!server?.openTitle || !rank || !server.summaryText || !sameTitleRevision(latest, server))
        return [];
      const text = recallPlainText(server.summaryText);
      const match = recallTitleMatch(parsed, text);
      if (!match.tier) return [];
      return [
        {
          ...row,
          titleInfo: server,
          summaryText: text,
          recallRank: { ...rank, ...match, ts: server.eventTs ?? rank.ts, start: 0, score: 0 },
          openRecall: server.openTitle,
        },
      ];
    });
    const lexical = recallRows.filter(
      (row) => !isRelated(row) && (ready || !recall?.busy || (row.recallRank?.tier ?? 0) >= 2)
    );
    const promotions =
      tab === 'all' && searchText
        ? new Map(
            lexical
              .filter(
                ({ id, recallRank }) =>
                  snapshot.orders.threads?.includes(id) ||
                  (recallRank?.promoteTitle && !snapshot.orders.messages?.includes(id))
              )
              .map((row) => [row.id, row])
          )
        : undefined;
    const directoryLast = tab === 'all' && !!searchText;
    let directory: CommandPaletteListSection | undefined;
    const sections = localSections.flatMap((section): CommandPaletteListSection[] => {
      if (section.id === 'users') {
        const separate = directoryLast && section.items.length > 0;
        const answer = buildPeopleSection(section, people, source, tab, parsed, t, separate);
        if (!directoryLast) return answer ? [answer] : [];
        directory = answer;
        if (!separate) return [];
      }
      // Merge by the canonical title key, after local section grading and before deduplication.
      const marks = new Map(section.marks);
      const rematch = (row: ExecutableCommandPaletteItem) => {
        if (row.kind !== 'thread' || row.openRecall) return row;
        const rootRemoved = !usable(row.id);
        if (rootRemoved && !messages.canKeepUntitledThread?.(row)) return;
        const titleInfo = rootRemoved ? undefined : displayTitles.get(row.id);
        const title = titleInfo?.summaryText;
        if (
          !rootRemoved &&
          !title &&
          (!row.titleInfo?.summaryText ||
            (!displayTitles.has(row.id) && usable(row.id, row.titleInfo)))
        )
          return row;
        if (title && (titleInfo === row.titleInfo || title === row.summaryText)) return row;
        // A redacted root's generic label is presentation, not a new searchable name.
        const summaryText = rootRemoved ? '' : (title ?? row.untitledSummaryText ?? '');
        if (!rootRemoved && !summaryText) return;
        // An observed withdrawal is resolved, not a missing title to hydrate on display.
        const updated = { ...row, titleInfo, summaryText, isFallbackSummary: false };
        const [match] = matchCommandPaletteSection({
          items: [updated],
          query: parsed,
          config: commandPaletteSearchConfig.threads,
        });
        if (!match) return;
        marks.set(row.id, match.marks);
        return rootRemoved
          ? { ...updated, summaryText: t('commandPalette.messageSearch.thread') }
          : updated;
      };
      const items: ExecutableCommandPaletteItem[] = [];
      for (const row of section.items) {
        const match = rematch(row);
        if (match) items.push(match);
        else {
          marks.delete(row.id);
          // A verified Recall promotion with the same key fills this slot, not a new one.
          const current = promotions?.get(row.id);
          if (current?.kind === 'thread' && current.titleInfo?.summaryText && current.openRecall)
            items.push(current);
        }
      }
      const limit = getCommandPaletteSectionLimit(section.id, tab);
      if (items.length < limit && section.overflow) {
        for (const match of section.overflow()) {
          const row = rematch(match.item);
          if (!row) continue;
          if (!marks.has(row.id)) marks.set(row.id, match.marks);
          items.push(row);
          if (items.length === limit) break;
        }
      }
      if (!items.length && section.id !== 'users') return [];
      return [
        {
          ...section,
          items,
          marks,
          title: t(TAB_LABEL_KEYS[section.id]),
          busy: section.id === 'users' && people.status === 'loading',
          recentVisits: getSectionRecentVisits({ id: section.id, items }, searchText, tab, t),
        },
      ];
    });
    const listed = new Set(sections.flatMap(({ items }) => items.map(({ id }) => id)));
    if (tab === 'threads') {
      const rows = hold(
        'threads',
        recallRows.filter(({ id }) => !listed.has(id)),
        20
      );
      if (!rows.length) return sections;
      const threads = sections[0] ?? { id: 'threads', title: t(TAB_LABEL_KEYS.threads), items: [] };
      return [{ ...threads, items: [...threads.items, ...rows] }];
    }
    if (!getCommandPaletteSectionOrder(tab, !!searchText).includes('messages')) return sections;
    if (promotions && lexical.some(({ id }) => !listed.has(id))) {
      const at = sections.findIndex(({ id }) => id === 'threads');
      const threads = sections[at];
      const limit = getCommandPaletteSectionLimit('threads', tab) - (threads?.items.length ?? 0);
      const titles = [...promotions.values()].filter(({ id }) => !listed.has(id));
      const rows = hold('threads', titles, limit, !cursor.interacted);
      if (rows.length) {
        for (const { id } of rows) listed.add(id);
        if (threads) sections[at] = { ...threads, items: [...threads.items, ...rows] };
        else sections.push({ id: 'threads', title: t(TAB_LABEL_KEYS.threads), items: rows });
      }
    }
    const ranked = new Map<string, ExecutableCommandPaletteItem>();
    for (const candidate of [...lexical, ...messages.items]) {
      if (listed.has(candidate.id) || isRelated(candidate)) continue;
      const server = candidate.kind === 'message' && messages.titles?.get(candidate.id);
      // A superseded direct hit cannot borrow the newer revision's label or action.
      if (server && !sameTitleRevision(displayTitles.get(candidate.id), server)) continue;
      const key = candidate.kind === 'message' && candidate.threadTitleKey;
      const title = key ? displayTitles.get(key) : undefined;
      const row =
        candidate.kind === 'message' && key && (title !== candidate.titleInfo || !usable(key))
          ? { ...candidate, threadName: title?.summaryText ?? '', titleInfo: title }
          : candidate;
      const previous = ranked.get(row.id);
      if (!previous) ranked.set(row.id, row);
      else if (
        previous.kind === 'message' &&
        row.kind === 'message' &&
        !previous.titleInfo?.summaryText
      ) {
        if (previous.threadName === undefined && row.threadName !== undefined)
          ranked.set(row.id, row);
        else if (row.threadName) ranked.set(row.id, { ...previous, threadName: row.threadName });
      }
    }
    const items = hold(
      'messages',
      [...ranked.values()].sort(compareHits),
      getCommandPaletteSectionLimit('messages', tab),
      !cursor.interacted || (!snapshot.settled && !(messagesFirst && orders.threads?.length))
    );
    for (const { id } of items) listed.add(id);
    const relatedCandidates = complete
      ? recallRows.filter((item) => isRelated(item) && !listed.has(item.id))
      : [];
    const nothingElse = complete && !relatedCandidates.length;
    const notes = messageNotes(messages, parsed, recall, items.length, nothingElse, t);
    if (!messagesFirst && tab === 'all' && parsed.whole && !cursor.interacted)
      messagesFirst =
        Math.max(0, ...items.map(phraseTier)) >
        Math.max(0, ...localSections.map(({ phrase }) => phrase));
    if (searchText && (complete || messagesFirst))
      items.push({
        id: 'search-page',
        kind: 'search-page',
        term: searchText,
        onSelect: () => messages.openSearchPage(searchText),
      });
    const messageSection: CommandPaletteListSection = {
      id: 'messages',
      title: t(TAB_LABEL_KEYS.messages),
      items,
      trailingNotes: [
        ...notes.map((text, i) => ({ id: i ? 'messages-reason' : 'messages-note', text })),
        ...(recallNotice ? [{ id: 'meaning-setup', text: recallNotice }] : []),
      ],
      busy: messages.status === 'loading' || recall?.busy,
    };
    if (messagesFirst) sections.unshift(messageSection);
    else sections.push(messageSection);
    if (directory && frozen) sections.push(directory);
    const related = hold(
      'related',
      tab !== 'all' || people.status !== 'loading' ? relatedCandidates : [],
      tab === 'all' ? 3 : 20
    );
    if (related.length)
      sections.push({ id: 'related', title: t('recall.related'), items: related });
    return sections;
  };
  const visibleSections = chatStart ? [buildStartChatSection(chatStart, t)] : resultSections();
  const items = visibleSections.flatMap((section) => section.items);
  const pin = !!searchText && !page && !chatStart;
  // Bridge the worker's reply with paint-only rows, never with an old keyboard target.
  const bridge =
    pin &&
    recall?.ready === false &&
    previous?.revision === paintRevision &&
    items.every(({ kind }) => kind === 'search-page')
      ? previous
      : undefined;
  const displayedSections = bridge?.sections ?? visibleSections;
  const visibleItems = bridge ? [] : items;
  const rowIds = visibleItems.map((item) => item.id);
  const selectedIndex = !pin
    ? getCommandPaletteHighlightIndex(rowIds, cursor.id, chatStart ? 0 : cursor.index)
    : cursor.id
      ? rowIds.indexOf(cursor.id)
      : visibleItems.findIndex(({ kind }) => kind !== 'search-page' || visibleItems.length === 1);
  const selectedItem = visibleItems[selectedIndex];
  const target = cursor.id ?? (selectedItem?.kind === 'search-page' ? undefined : selectedItem?.id);
  const index = selectedIndex < 0 ? cursor.index : selectedIndex;
  if (
    pin &&
    (ordersChanged ||
      target !== cursor.id ||
      index !== cursor.index ||
      frozen !== snapshot.settled ||
      messagesFirst !== snapshot.messagesFirst)
  )
    setSnapshot({
      cursor: { ...cursor, id: target, index },
      orders,
      settled: frozen,
      messagesFirst,
    });
  const chooseRow = (id: string | undefined, at: number) =>
    setSnapshot({ ...snapshot, cursor: { id, index: at, interacted: true } });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!previous) return undefined;
    const timer = setTimeout(() => setPrevious(undefined), 600);
    return () => clearTimeout(timer);
  }, [previous]);

  // A page's highlighted choice shows what it would do (the Theme page: the theme), taken back
  // as the highlight moves on, the page closes or the palette goes. A row that typed text finds
  // on the first list shows nothing: the highlight lands there without the person's doing.
  const preview = pageId
    ? source.pages[pageId].items.find((choice) => choice.id === selectedItem?.id)?.preview
    : undefined;
  useEffect(() => preview?.(), [preview]);

  const startOver = () => {
    setSnapshot(emptySnapshot);
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  };

  const chooseTab = (nextTab: CommandPaletteTab) => {
    if (startingRef.current) return;
    setChatStart(undefined);
    setTab(nextTab);
    setPrevious(undefined);
    startOver();
  };

  const changeQuery = (next: string) => {
    const sections =
      pin && recall
        ? displayedSections.flatMap(({ id, title, items, marks }) => {
            const rows = items.filter(({ kind }) => kind !== 'search-page');
            return id !== 'related' && rows.length ? [{ id, title, items: rows, marks }] : [];
          })
        : [];
    setPrevious(sections.length ? { sections, revision: paintRevision } : undefined);
    setChatStart(undefined);
    setQuery(next);
    navigatingRef.current = false;
    startOver();
  };

  const confirmChat = async () => {
    if (!chatStart || startingRef.current) return;
    const { person } = chatStart;
    startingRef.current = true;
    setChatStart({ person, state: 'starting' });
    try {
      await person.startChat?.();
      setQuery('');
      requestClose();
    } catch {
      setChatStart({ person, state: 'failed' });
    } finally {
      startingRef.current = false;
    }
  };

  /** Opens a page with its choice in effect highlighted, keeping the text and `row` for Back. */
  const openPage = (id: CommandPalettePageId, row: string) => {
    const current = source.pages[id].items.find((choice) => choice.current === true);
    setPage({ id, query, cursor: { id: row, index: rowIds.indexOf(row) } });
    setPrevious(undefined);
    setQuery('');
    // Without a choice in effect, the index puts the highlight on the first one.
    setSnapshot({ ...emptySnapshot, cursor: { id: current?.id, index: 0 } });
    navigatingRef.current = false;
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  };

  /** Closes the page: the tabs, the text and the highlighted row are as they were. */
  const goBack = () => {
    if (!page) return;
    setQuery(page.query);
    setSnapshot({ ...emptySnapshot, cursor: page.cursor });
    setPage(undefined);
    navigatingRef.current = false;
  };

  const handleSelect = (item: ExecutableCommandPaletteItem) => {
    if (bridge) return;
    if (item.kind === 'start-chat') {
      void confirmChat();
      return;
    }
    if (item.kind === 'user' && item.startChat) {
      // The person gets an invite, so the palette asks first. Their row keeps the highlight for
      // when the person goes back.
      chooseRow(item.id, visibleItems.indexOf(item));
      setChatStart({ person: item, state: 'asking' });
      return;
    }
    if (item.kind === 'action' && item.page) {
      openPage(item.page, item.id);
      return;
    }
    if (item.kind === 'action' && (item.keepOpen || (page && item.current !== undefined))) {
      // The palette stays open on the row, which shows its new state or check mark.
      chooseRow(item.id, visibleItems.indexOf(item));
      item.onSelect?.();
      return;
    }
    if (item.openRecall) {
      void item.openRecall().then((opened) => {
        if (opened) requestClose();
      });
      return;
    }
    item.onSelect?.();
    setQuery('');
    requestClose();
  };

  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (event) => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (chatStart && event.key === 'Escape') {
      // Back to the results; the dialog must not close on the same key.
      event.preventDefault();
      event.stopPropagation?.();
      if (!startingRef.current) setChatStart(undefined);
      return;
    }
    if (
      page &&
      (event.key === 'Escape' || (event.key === 'Backspace' && query === '' && !event.repeat))
    ) {
      // Back to the first list; the dialog must not close on the same key. A Backspace held to
      // empty the field does not leave the page as it repeats past the text's start.
      event.preventDefault();
      event.stopPropagation?.();
      goBack();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // The question is the only row.
      if (chatStart) return;
      navigatingRef.current = true;
      const count = visibleItems.length;
      if (count === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const from =
        selectedIndex < 0 ? Math.min(cursor.index, count) - Number(step > 0) : selectedIndex;
      const next = (from + step + count) % count;
      chooseRow(visibleItems[next]?.id, next);
      return;
    }

    if (event.key === 'Enter') {
      if (!selectedItem) return;
      event.preventDefault();
      handleSelect(selectedItem);
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      setQuery('');
      requestClose();
      return;
    }

    const plainTab = event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey;
    if (plainTab && !event.shiftKey) {
      const dialog = event.currentTarget.closest('[role="dialog"]');
      const selector = '[data-dialog-notice-slot] button:not(:disabled)';
      const noticeButton =
        tab === 'messages' && !page
          ? resultsRef.current?.querySelector<HTMLButtonElement>(
              '[data-note="meaning-setup"] button:not(:disabled)'
            )
          : (page || tab === COMMAND_PALETTE_TABS.at(-1)) &&
            (dialog?.querySelector<HTMLButtonElement>(selector) ??
              dialog?.parentElement?.querySelector<HTMLButtonElement>(selector));
      if (noticeButton) {
        event.preventDefault();
        event.stopPropagation?.();
        noticeButton.focus();
        return;
      }
    }

    if (page && plainTab) {
      // A page has no tabs. Keep focus in the field so Escape goes back.
      event.preventDefault();
      event.stopPropagation?.();
      inputRef.current?.focus();
      return;
    }

    const input = event.currentTarget;
    // A page has no tabs, so the arrows move the caret there.
    const tabStep = page
      ? 0
      : getCommandPaletteTabStep({
          key: event.key,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          query: input.value ?? query,
          selectionStart: input.selectionStart ?? null,
          selectionEnd: input.selectionEnd ?? null,
          navigating: navigatingRef.current,
          textDirection: directionOf(input),
          tabDirection: directionOf(tabListRef.current),
        });
    if (tabStep !== 0) {
      event.preventDefault();
      event.stopPropagation?.();
      // focus-trap handles Tab in the capture phase, so restore input focus afterward.
      if (plainTab) inputRef.current?.focus();
      chooseTab(getNextCommandPaletteTab(COMMAND_PALETTE_TABS, tab, tabStep));
      return;
    }

    // Any other key edits the text or moves the caret.
    if (!MODIFIER_KEYS.has(event.key)) navigatingRef.current = false;
  };

  const shortcutLabel = getCommandPaletteShortcutLabel();

  return (
    <div
      className={css.Palette}
      style={{ paddingBottom: mobileSheet ? 'env(safe-area-inset-bottom, 0px)' : undefined }}
    >
      <div className={css.Search}>
        <TextField
          ref={inputRef}
          dir={query ? 'auto' : undefined}
          className={css.Input}
          before={
            <>
              <Icon src={Icons.Search} size="300" aria-hidden />
              {page && (
                // eslint-disable-next-line mindroom/no-raw-button -- The breadcrumb returns to the parent page without taking focus from search.
                <button
                  type="button"
                  className={css.PageChip}
                  data-page-chip={page.id}
                  aria-label={`${t('thread.back')} ${pageTitle ?? ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    goBack();
                    inputRef.current?.focus();
                  }}
                >
                  <Icon src={Icons.ChevronLeft} size="100" aria-hidden data-directional />
                  <span className={css.PageChipTitle}>{pageTitle}</span>
                </button>
              )}
            </>
          }
          clear={
            query
              ? { label: t('commandPalette.clearSearch'), onClear: () => changeQuery('') }
              : undefined
          }
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={
            selectedItem ? getCommandPaletteOptionId(listId, selectedItem.id) : undefined
          }
          aria-label={pageTitle ?? t('commandPalette.inputAria')}
          placeholder={t(page ? 'commandPalette.filterLabel' : 'commandPalette.placeholder')}
          value={query}
          readOnly={chatStart?.state === 'starting'}
          onChange={(event) => changeQuery(event.currentTarget.value)}
          onKeyDown={handleKeyDown}
          onPointerDown={() => {
            navigatingRef.current = false;
          }}
        />
        <DialogCloseButton label={t('commandPalette.closeAria')} onClick={requestClose} />
      </div>
      {!page && (
        <PaletteTabs
          listRef={tabListRef}
          tab={tab}
          tabId={tabId}
          panelId={panelId}
          onChoose={(id) => {
            chooseTab(id);
            inputRef.current?.focus();
          }}
        />
      )}
      <SheetScrollArea
        scrollRef={resultsRef}
        id={panelId}
        viewportClassName={css.Results}
        role={page ? undefined : 'tabpanel'}
        aria-labelledby={page ? undefined : tabId(tab)}
      >
        <CommandPaletteList
          id={listId}
          label={t('commandPalette.resultsLabel')}
          sections={displayedSections}
          scrollRef={resultsRef}
          listed={[tab, pageId, chatStart?.person.id, query].join()}
          selectedItemId={selectedItem?.id}
          onHighlight={(itemId) => {
            // The question's row must not take the person's highlight away.
            if (bridge || chatStart || (cursor.interacted && cursor.id === itemId)) return;
            chooseRow(itemId, rowIds.indexOf(itemId));
          }}
          onSelect={handleSelect}
        />
        {displayedSections.length === 0 && (
          <div className={css.Empty}>
            <Icon src={Icons.Search} size="400" />
            <span className={css.EmptyTitle}>{t('commandPalette.noResults')}</span>
            {/* It says to choose another category, and a page has none. */}
            {!page && (
              <span className={css.EmptyDescription}>{t('commandPalette.emptyDescription')}</span>
            )}
          </div>
        )}
      </SheetScrollArea>
      <div className={css.Footer}>
        <div className={css.KeyboardHints}>
          <span className={css.Hint}>
            <kbd className={css.Key}>↑</kbd>
            <kbd className={css.Key}>↓</kbd> {t('commandPalette.navigate')}
          </span>
          <span className={css.Hint}>
            <kbd className={css.Key}>↵</kbd> {t('commandPalette.select')}
          </span>
          {page ? (
            <span className={css.Hint}>
              <kbd className={css.Key}>esc</kbd> {t('thread.back')}
            </span>
          ) : (
            <span className={css.Hint}>
              <kbd className={css.Key}>Tab</kbd> {t('commandPalette.switchTabs')}
            </span>
          )}
          <span className={css.Hint}>
            <kbd className={css.Key}>{shortcutLabel}</kbd>
          </span>
        </div>
        <span role="status" aria-live="polite">
          {getResultCountLabel(displayedSections, t)}
        </span>
      </div>
    </div>
  );
}
