import type { UseCommandPaletteRecall } from './useCommandPaletteRecall';
import {
  compareRecallWords,
  parseRecallQuery,
  PHRASE_TIER,
  type RecallQuery,
} from '../search/recallIndex';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { type TFunction } from 'i18next';
import { useIOSThreadTap } from '../lib/hooks/useIOSThreadTap';
import { isIOS } from '../lib/user-agent';
import {
  KeyboardEventHandler,
  type RefObject,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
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
  type PressedPaletteThread,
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
  isMessageSearchAction,
  type CommandPalettePageId,
  type CommandPaletteTab,
} from './commandPaletteTypes';
import {
  isPaletteServerOnline,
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
  phase: 'pending' | 'backfilling' | 'frozen';
  messagesFirst?: boolean;
};
const emptySnapshot: Snapshot = { cursor: { index: 0 }, orders: {}, phase: 'pending' };
type OpenPage = { id: CommandPalettePageId; query: string; cursor: Cursor };
const PAGE_LIMIT = 50;
const THREAD_OPTION = '[role="option"][data-kind="thread"]';

const phraseTier = ({ recallRank }: ExecutableCommandPaletteItem) =>
  recallRank && recallRank.tier >= PHRASE_TIER ? recallRank.tier : 0;
const isRelated = (item: ExecutableCommandPaletteItem) => item.related;
const compareHits = (a: ExecutableCommandPaletteItem, b: ExecutableCommandPaletteItem) =>
  a.recallRank && b.recallRank ? compareRecallWords(a.recallRank, b.recallRank) : 0;

const offlineMessageNote = (recall: ReturnType<UseCommandPaletteRecall>, t: TFunction) =>
  t(recall ? 'recall.offline' : 'errors.noConnection');

const messageNotes = (
  messages: CommandPaletteMessages,
  query: RecallQuery,
  recall: ReturnType<UseCommandPaletteRecall>,
  count: number,
  noMatches: boolean,
  t: TFunction
) => {
  if (!query.text) return [t('commandPalette.messageSearch.hint')];
  if (messages.status === 'offline')
    return recall?.note === 'recall.messageUnavailable' ? [t(recall.note)] : [];
  if (messages.status === 'error')
    return [t('mindroomUi.message-search.messageSearch.searchFailed')];
  const notes = [];
  if (noMatches && !recall?.busy)
    notes.push(
      query.strict
        ? t('commandPalette.messageSearch.noExact')
        : t('mindroomUi.message-search.messageSearch.noResultsFor', { term: query.text })
    );
  const note = recall?.note;
  if (note && (count < 3 || note === 'recall.messageUnavailable')) notes.push(t(note));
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
  section: CommandPaletteLocalSection,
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

const getResultCountLabel = (
  sections: readonly CommandPaletteListSection[],
  t: TFunction,
  showEmpty: boolean
) => {
  const count = sections.reduce((total, section) => total + countPaletteMatches(section), 0);
  if (count === 0) return showEmpty ? t('commandPalette.noResults') : undefined;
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
  const [heldThread, setHeldThread] = useState<PressedPaletteThread & { scope: string }>();
  const pressedOption = useRef<{ pointerId: number; owner: Element }>(undefined);
  const [previousSections, setPreviousSections] = useState<CommandPaletteListSection[]>([]);
  const { cursor } = snapshot;
  const [chatStart, setChatStart] = useState<ChatStart>();
  const [page, setPage] = useState<OpenPage>();
  // Set while a chat is being started, so a second Enter cannot start another.
  const startingRef = useRef(false);
  const openingRef = useRef<{ id: string } | undefined>(undefined);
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
  const listed = [tab, pageId, chatStart?.person.id, query].join();
  const pressedThread = heldThread?.scope === listed ? heldThread : undefined;
  const ios = isIOS();
  const pageTitle = pageId ? source.pages[pageId].title : undefined;
  // A page lists only its own choices, so the server is not asked.
  const messages = useMessages(parsed, !page && (tab === 'all' || tab === 'messages'));
  const recall = useRecall(
    parsed,
    !page && (tab === 'all' || tab === 'messages' || tab === 'threads'),
    tab === 'threads'
  );
  const recallNotice = useRecallNotice(
    !page && !chatStart && (tab === 'messages' || (tab === 'all' && !!searchText)),
    () => inputRef.current?.focus()
  );
  const directoryAnswer = usePeople(
    query,
    !page && !parsed.strict && (tab === 'all' || tab === 'users')
  );
  const waited = useSettledText(query, 600) === query;
  const offline = messages.status === 'offline';
  // All can show downloaded matches without waiting for a paused directory query.
  const people: CommandPalettePeople =
    offline && tab === 'all' && directoryAnswer.status === 'loading'
      ? { ...directoryAnswer, status: 'idle' }
      : directoryAnswer;
  const settled = offline || messages.status === 'done' || messages.status === 'error';
  const ready = waited || (settled && recall?.ready !== false);
  const complete = settled && ready;
  const finalized = complete && !messages.refreshing;
  // Once the directory can show, keep it eligible while messages backfill on reconnect.
  const phase =
    !offline && (snapshot.phase === 'frozen' || finalized)
      ? 'frozen'
      : complete || snapshot.phase !== 'pending'
        ? 'backfilling'
        : 'pending';
  const localSections = useMemo(
    () =>
      pageId ? [] : getCommandPaletteLocalSections({ source, tab, query: parsed, pressedThread }),
    [pageId, source, tab, parsed, pressedThread]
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
    const pinned = id === 'messages' ? cursor.id : undefined;
    // Append only if the normal order left out the returning match, and keep Related in place.
    if (
      pinned &&
      !rows.some((row) => row.id === pinned) &&
      !snapshot.orders.related?.includes(pinned)
    ) {
      const row = ranked.find((candidate) => candidate.id === pinned);
      if (row) rows.push(row);
    }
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
      return [
        {
          ...section,
          title: t(TAB_LABEL_KEYS[section.id]),
          busy: section.id === 'users' && people.status === 'loading',
          recentVisits: getSectionRecentVisits(section, searchText, tab, t),
        },
      ];
    });
    const listed = new Set(sections.flatMap(({ items }) => items.map(({ id }) => id)));
    const extra = (recall?.items ?? []).filter(({ id }) => !listed.has(id));
    if (tab === 'threads') {
      const rows = hold('threads', extra, 20);
      if (!rows.length) return sections;
      const threads = sections[0] ?? { id: 'threads', title: t(TAB_LABEL_KEYS.threads), items: [] };
      return [{ ...threads, items: [...threads.items, ...rows] }];
    }
    if (!getCommandPaletteSectionOrder(tab, !!searchText).includes('messages')) return sections;
    const lexical = extra.filter(
      (row) => !isRelated(row) && (ready || !recall?.busy || (row.recallRank?.tier ?? 0) >= 2)
    );
    if (tab === 'all' && lexical.length) {
      const at = sections.findIndex(({ id }) => id === 'threads');
      const threads = sections[at];
      const limit = getCommandPaletteSectionLimit('threads', tab) - (threads?.items.length ?? 0);
      const titles = lexical.filter(
        ({ id, recallRank }) => recallRank?.promoteTitle && !snapshot.orders.messages?.includes(id)
      );
      const rows = hold('threads', titles, limit, !cursor.interacted);
      if (rows.length) {
        for (const { id } of rows) listed.add(id);
        if (threads) sections[at] = { ...threads, items: [...threads.items, ...rows] };
        else sections.push({ id: 'threads', title: t(TAB_LABEL_KEYS.threads), items: rows });
      }
    }
    const ranked = new Map<string, ExecutableCommandPaletteItem>();
    for (const row of [...lexical, ...messages.items]) {
      if (listed.has(row.id) || isRelated(row)) continue;
      const previous = ranked.get(row.id);
      if (!previous) {
        ranked.set(row.id, row);
      } else if (previous.kind === 'message' && row.kind === 'message') {
        if (previous.threadName === undefined && row.threadName !== undefined)
          ranked.set(row.id, row);
        else if (row.threadName) ranked.set(row.id, { ...previous, threadName: row.threadName });
      }
    }
    const rankedRows = [...ranked.values()].sort(compareHits);
    const relatedCandidates = complete
      ? extra.filter((item) => isRelated(item) && !listed.has(item.id))
      : [];
    const availableRelated = tab !== 'all' || people.status !== 'loading' ? relatedCandidates : [];
    const showDirectory = phase !== 'pending';
    // A pinned cursor can outlive its matches; refill only if there is nothing left to hold.
    const noSurvivingMatches =
      !listed.size &&
      !(showDirectory && directory?.items.length) &&
      !snapshot.orders.messages?.some((id) => ranked.has(id)) &&
      !availableRelated.some(({ id }) => snapshot.orders.related?.includes(id));
    const items = hold(
      'messages',
      rankedRows,
      getCommandPaletteSectionLimit('messages', tab),
      offline ||
        !cursor.interacted ||
        noSurvivingMatches ||
        (snapshot.phase !== 'frozen' && !(messagesFirst && orders.threads?.length))
    );
    for (const { id } of items) listed.add(id);
    const related = hold(
      'related',
      availableRelated.filter(({ id }) => !listed.has(id)),
      tab === 'all' ? 3 : 20
    );
    for (const { id } of related) listed.add(id);
    const noMatches = finalized && !ranked.size && !relatedCandidates.length;
    const notes = messageNotes(messages, parsed, recall, items.length, noMatches, t);
    if (!messagesFirst && tab === 'all' && parsed.whole && !cursor.interacted)
      messagesFirst =
        Math.max(0, ...items.map(phraseTier)) >
        Math.max(0, ...localSections.map(({ phrase }) => phrase));
    if (tab === 'all' && rankedRows.some(({ id }) => !listed.has(id)))
      items.push({ id: 'show-more-messages', kind: 'more-messages' });
    if (!offline && searchText && (complete || messagesFirst))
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
      busy: messages.status === 'loading' || messages.refreshing || recall?.busy,
    };
    if (messagesFirst) sections.unshift(messageSection);
    else sections.push(messageSection);
    if (directory && showDirectory) sections.push(directory);
    if (related.length)
      sections.push({ id: 'related', title: t('recall.related'), items: related });
    return sections;
  };
  const visibleSections = chatStart ? [buildStartChatSection(chatStart, t)] : resultSections();
  const items = visibleSections.flatMap((section) => section.items);
  const pin = !!searchText && !page && !chatStart;
  // Bridge the worker's reply with paint-only rows, never with an old keyboard target.
  const canBridge = !offline && pin && recall?.ready === false && previousSections.length > 0;
  const bridging = canBridge && items.every(isMessageSearchAction);
  const displayedSections = bridging ? previousSections : visibleSections;
  const threadTap = useIOSThreadTap(THREAD_OPTION, !bridging, listed, (owner) => {
    const itemId = owner.getAttribute('data-item-id');
    const item = items.find(({ id }) => id === itemId);
    if (item?.kind !== 'thread') return undefined;
    const held: PressedPaletteThread & { scope: string } = {
      id: item.id,
      scope: listed,
      origin: item.openRecall ? 'recall' : 'local',
    };
    setHeldThread(held);
    return () => setHeldThread((current) => (current === held ? undefined : current));
  });
  const offlineNote = offline && searchText ? offlineMessageNote(recall, t) : undefined;
  const countLabel = getResultCountLabel(displayedSections, t, !offlineNote);
  const visibleItems = bridging ? [] : items;
  const rowIds = visibleItems.map((item) => item.id);
  const firstMatch = visibleItems.findIndex((item) => !isMessageSearchAction(item));
  const selectedIndex = !pin
    ? getCommandPaletteHighlightIndex(rowIds, cursor.id, chatStart ? 0 : cursor.index)
    : cursor.id
      ? rowIds.indexOf(cursor.id)
      : firstMatch >= 0
        ? firstMatch
        : visibleItems.findIndex(({ kind }) => kind === 'search-page');
  const selectedItem = visibleItems[selectedIndex];
  const target =
    cursor.id ??
    (selectedItem && !isMessageSearchAction(selectedItem) ? selectedItem.id : undefined);
  const index = selectedIndex < 0 ? cursor.index : selectedIndex;
  if (
    pin &&
    (ordersChanged ||
      target !== cursor.id ||
      index !== cursor.index ||
      phase !== snapshot.phase ||
      messagesFirst !== snapshot.messagesFirst)
  )
    setSnapshot({
      cursor: { ...cursor, id: target, index },
      orders,
      phase,
      messagesFirst,
    });
  const chooseRow = (id: string | undefined, at: number) =>
    setSnapshot({ ...snapshot, cursor: { id, index: at, interacted: true } });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!previousSections.length) return undefined;
    const timer = setTimeout(() => setPreviousSections([]), 600);
    return () => clearTimeout(timer);
  }, [previousSections]);

  // A page's highlighted choice shows what it would do (the Theme page: the theme), taken back
  // as the highlight moves on, the page closes or the palette goes. A row that typed text finds
  // on the first list shows nothing: the highlight lands there without the person's doing.
  const preview = pageId
    ? source.pages[pageId].items.find((choice) => choice.id === selectedItem?.id)?.preview
    : undefined;
  useEffect(() => preview?.(), [preview]);

  // Drop an in-flight lookup on disconnect so reconnect cannot revive it or block a retry.
  useLayoutEffect(
    () => () => {
      openingRef.current = undefined;
    },
    [offline]
  );

  const close = () => {
    openingRef.current = undefined;
    requestClose();
  };

  const startOver = () => {
    openingRef.current = undefined;
    setSnapshot(emptySnapshot);
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  };

  const chooseTab = (nextTab: CommandPaletteTab) => {
    // Restore combobox focus after Tab capture, even if a chat start blocks the tab change.
    inputRef.current?.focus();
    if (startingRef.current) return;
    setChatStart(undefined);
    setTab(nextTab);
    setPreviousSections([]);
    startOver();
  };

  const changeQuery = (next: string) => {
    setPreviousSections(
      pin && recall
        ? displayedSections.flatMap(({ id, title, items, marks }) => {
            const rows = items.filter((item) => !isMessageSearchAction(item));
            return id !== 'related' && rows.length ? [{ id, title, items: rows, marks }] : [];
          })
        : []
    );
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
      close();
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
    setPreviousSections([]);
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
    if (bridging || openingRef.current?.id === item.id) return;
    openingRef.current = undefined;
    if (item.kind === 'more-messages') {
      chooseTab('messages');
      return;
    }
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
      const opening = { id: item.id };
      openingRef.current = opening;
      const isCurrent = () => openingRef.current === opening;
      void item.openRecall(isCurrent).then((opened) => {
        if (isCurrent()) {
          openingRef.current = undefined;
          if (opened) requestClose();
        }
      });
      return;
    }
    // The browser may have disconnected since the full-search action was painted.
    if (item.kind === 'search-page' && !isPaletteServerOnline()) return;
    item.onSelect?.();
    setQuery('');
    close();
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
      if (!event.repeat) handleSelect(selectedItem);
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      setQuery('');
      close();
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
      data-ios={ios || undefined}
      onTouchStart={threadTap.onTouchStart}
      onPointerDownCapture={(event) => {
        threadTap.onPointerDownCapture(event);
        if (!ios || !event.isPrimary) return;
        const owner =
          event.pointerType === 'touch' && event.target instanceof Element
            ? event.target.closest(THREAD_OPTION)
            : null;
        pressedOption.current = owner ? { pointerId: event.pointerId, owner } : undefined;
      }}
      onClickCapture={(event) => {
        const pressed = pressedOption.current;
        const { pointerId } = event.nativeEvent as PointerEvent;
        // WebKit may label the compatibility click as a mouse click with the same pointer ID.
        if (!pressed || !event.detail || pointerId !== pressed.pointerId) return;
        pressedOption.current = undefined;
        // A withdrawn option can lose touchend, yet WebKit clicks a different palette action.
        if (!event.currentTarget.contains(pressed.owner)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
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
        <DialogCloseButton label={t('commandPalette.closeAria')} onClick={close} />
      </div>
      {!page && (
        <PaletteTabs
          listRef={tabListRef}
          tab={tab}
          tabId={tabId}
          panelId={panelId}
          onChoose={chooseTab}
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
          listed={listed}
          selectedItemId={selectedItem?.id}
          selectedIndex={cursor.interacted ? selectedIndex : undefined}
          onHighlight={(itemId) => {
            // The question's row must not take the person's highlight away.
            if (bridging || chatStart || (cursor.interacted && cursor.id === itemId)) return;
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
          {offlineNote && <span>{offlineNote}</span>}
          {offlineNote && countLabel && ' · '}
          {countLabel}
        </span>
      </div>
    </div>
  );
}
