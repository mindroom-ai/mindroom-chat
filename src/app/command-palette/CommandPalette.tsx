import type { UseCommandPaletteRecall } from './useCommandPaletteRecall';
import {
  compareRecallWords,
  parseRecallQuery,
  PHRASE_TIER,
  type RecallWordRank,
} from '../search/recallIndex';
import { recallTargetKey } from '../search/recallSources';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { type TFunction } from 'i18next';
import {
  KeyboardEventHandler,
  type RefObject,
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
} from './commandPaletteResults';
import { countLeadingRecentVisits } from './commandPaletteRecentVisits';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';
import {
  CommandPaletteList,
  countPaletteMatches,
  getCommandPaletteOptionId,
  type CommandPaletteListNote,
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
  holdPaletteOrder,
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
  /** The server's user directory: a hook, called on every render with the typed text. */
  usePeople: UseCommandPalettePeople;
  /** The tab it opens on; it remembers no tab between openings. */
  initialTab?: CommandPaletteTab;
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

/** The highlighted row by ID, and the index where it was, for when that row leaves. */
type Highlight = { id?: string; index: number };

/** An open page of choices, with the typed text and the highlighted row to go back to. */
type OpenPage = { id: CommandPalettePageId; query: string; highlight: Highlight };

// A page lists all of its choices.
const PAGE_LIMIT = 50;

const wordRank = (item: ExecutableCommandPaletteItem): RecallWordRank =>
  item.recallRank ?? { key: '', tier: 0, score: 0, ts: 0, start: 0 };
const isRelated = (item: ExecutableCommandPaletteItem) => item.kind === 'message' && item.related;

type Held = {
  sections: Record<string, string[]>;
  target?: string;
  index: number;
  settled?: boolean;
};
const holdRows = (
  shown: string[],
  items: ExecutableCommandPaletteItem[],
  limit: number,
  canLead = false,
  canGrow = true
) => {
  const byId = new Map(items.map((item) => [item.id, item]));
  const kept = new Set(shown);
  const ranked = items.map((item) => ({ id: item.id, lead: wordRank(item).tier === PHRASE_TIER }));
  return holdPaletteOrder(shown, ranked, canLead, canGrow)
    .filter((id, i) => i < limit || kept.has(id))
    .map((id) => byId.get(id)!);
};

const buildMessageSection = (
  messages: CommandPaletteMessages,
  searchText: string,
  tab: CommandPaletteTab,
  t: TFunction,
  listedTitles: ReadonlySet<string>,
  local: ExecutableCommandPaletteItem[],
  recall: ReturnType<UseCommandPaletteRecall>,
  shown: string[],
  canLead: boolean,
  canGrow: boolean,
  ready: boolean
): CommandPaletteListSection => {
  const settled = messages.status === 'done' || messages.status === 'error';
  const unique = new Map<string, ExecutableCommandPaletteItem>();
  for (const item of [...local.filter((row) => !isRelated(row)), ...messages.items]) {
    const id = item.recallKey ?? item.id;
    if (!listedTitles.has(id) && !unique.has(id))
      unique.set(id, id === item.id ? item : { ...item, id });
  }
  const ranked = [...unique.values()].sort((a, b) => compareRecallWords(wordRank(a), wordRank(b)));
  const candidates = ranked.filter((item) => ready || wordRank(item).tier === PHRASE_TIER);
  const items = holdRows(
    shown,
    candidates,
    getCommandPaletteSectionLimit('messages', tab),
    canLead,
    canGrow
  );
  const notes: CommandPaletteListNote[] = [];
  const add = (text: string) => notes.push({ id: 'messages-note', text });
  if (!searchText) add(t('commandPalette.messageSearch.hint'));
  else if (messages.status === 'error')
    add(t('mindroomUi.message-search.messageSearch.searchFailed'));
  else if (parseRecallQuery(searchText).strict && settled && ready && !ranked.length)
    add(t('commandPalette.messageSearch.noExact'));
  else if (recall?.note && (items.length < 3 || recall.note !== 'recall.partial'))
    add(t(recall.note));
  else if (messages.encryptedRooms) add(t('commandPalette.messageSearch.encrypted'));
  else if (settled && ready && !ranked.length)
    add(t('mindroomUi.message-search.messageSearch.noResultsFor', { term: searchText }));
  if (searchText && settled && ready) {
    items.push({
      id: 'search-page',
      kind: 'search-page',
      term: searchText,
      onSelect: () => messages.openSearchPage(searchText),
    });
  }
  return {
    id: 'messages',
    title: t(TAB_LABEL_KEYS.messages),
    items,
    trailingNotes: notes,
    busy: messages.status === 'loading' || recall?.busy,
  };
};

/**
 * The people found locally and the server's people the palette does not list already, ranked
 * together by how well they match the text: equal matches keep the local ones above, so those
 * rows stay put, while the server's exact match goes above near local ones. All takes only as
 * many as fit its limit, plus a Matrix ID typed in full. A spinner beside the title shows while
 * the server is asked, and a failed search adds one quiet line after the rows.
 */
const buildPeopleSection = (
  local: CommandPaletteLocalSection,
  people: CommandPalettePeople,
  source: CommandPaletteSource,
  tab: CommandPaletteTab,
  searchText: string,
  t: TFunction
): CommandPaletteListSection | undefined => {
  let { items, marks } = local;
  if (people.items.length > 0) {
    const listed = new Set(
      source.getUsers({ exhaustive: true, includeRelatedRooms: true }).map((user) => user.userId)
    );
    const found = people.items.filter((item) => !listed.has(item.userId));
    const limit = Math.max(getCommandPaletteSectionLimit('users', tab), items.length);
    const localPeople = items.filter(
      (item): item is ExecutableCommandPaletteUserItem => item.kind === 'user'
    );
    const ranked = rankCommandPalettePeople(
      [...localPeople, ...found.filter((item) => !item.typedId)],
      searchText
    ).slice(0, limit);
    items = [...ranked.map(({ item }) => item), ...found.filter((item) => item.typedId)];
    marks = new Map(ranked.map(({ item, marks: itemMarks }) => [item.id, itemMarks]));
  }
  const busy = people.status === 'loading';
  const trailingNotes =
    people.status === 'error'
      ? [{ id: 'people-error', text: t('commandPalette.peopleSearch.failed') }]
      : undefined;
  if (items.length === 0 && !busy && !trailingNotes) return undefined;
  return { id: 'users', title: t(TAB_LABEL_KEYS.users), items, marks, busy, trailingNotes };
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

export function CommandPalette({
  requestClose,
  source,
  useMessages,
  useRecall = noRecall,
  usePeople,
  initialTab = 'all',
  mobileSheet = false,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<CommandPaletteTab>(initialTab);
  // The highlighted row by ID, so rows that arrive later never move it; the index is where it
  // was, for when that row leaves.
  const [highlight, setHighlight] = useState<Highlight>({ index: 0 });
  const [chatStart, setChatStart] = useState<ChatStart>();
  const [page, setPage] = useState<OpenPage>();
  // Set while a chat is being started, so a second Enter cannot start another.
  const startingRef = useRef(false);
  const held = useRef<Held>({ sections: {}, index: 0 });
  // True after the up or down arrow, until the person edits or moves the caret.
  const navigatingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const panelId = `${listId}-panel`;
  const tabId = (id: CommandPaletteTab) => `${listId}-tab-${id}`;
  const searchText = query.trim();
  const pageId = page?.id;
  const pageTitle = pageId ? source.pages[pageId].title : undefined;
  // A page lists only its own choices, so the server is not asked.
  const messages = useMessages(query, !page && (tab === 'all' || tab === 'messages'));
  const recall = useRecall(
    query,
    !page && !chatStart && (tab === 'all' || tab === 'messages' || tab === 'threads'),
    tab === 'threads'
  );
  const strict = parseRecallQuery(searchText).strict;
  const people = usePeople(query, !page && !strict && (tab === 'all' || tab === 'users'));
  const waited = useSettledText(query, 600) === query;
  const settled = messages.status === 'done' || messages.status === 'error';
  const prior = held.current; // Only the last committed rows, never a speculative render.
  const interactive = !!highlight.id;
  const resultSections = useMemo((): CommandPaletteListSection[] => {
    if (pageId) {
      const { title, items } = source.pages[pageId];
      const choices = matchCommandPaletteSection({
        items,
        query: searchText,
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
    let directoryOnly: CommandPaletteListSection | undefined;
    const sections = getCommandPaletteLocalSections({ source, tab, searchText }).flatMap(
      (section): CommandPaletteListSection[] => {
        if (section.id === 'users') {
          const peopleSection = buildPeopleSection(section, people, source, tab, searchText, t);
          if (tab === 'all' && searchText && !section.items.length) {
            directoryOnly = peopleSection;
            return [];
          }
          return peopleSection ? [peopleSection] : [];
        }
        const recentVisits = getSectionRecentVisits(section, searchText, tab, t);
        return [
          {
            ...section,
            title: t(TAB_LABEL_KEYS[section.id]),
            ...(recentVisits ? { recentVisits } : undefined),
          },
        ];
      }
    );
    const found = new Set(
      sections.flatMap((section) =>
        section.items.flatMap((item) =>
          item.kind === 'thread' ? [recallTargetKey('title', item.roomId, item.threadId)] : []
        )
      )
    );
    const local = (recall?.items ?? []).filter((item) => !found.has(item.recallKey ?? ''));
    if (tab === 'threads' && local.length) {
      const threads = sections[0] ?? { id: 'threads', title: t(TAB_LABEL_KEYS.threads), items: [] };
      return [
        {
          ...threads,
          items: [
            ...threads.items,
            ...holdRows(prior.sections.threads ?? [], local, 20, !interactive),
          ],
        },
      ];
    }
    if (!getCommandPaletteSectionOrder(tab, !!searchText).includes('messages')) return sections;
    sections.push(
      buildMessageSection(
        messages,
        searchText,
        tab,
        t,
        found,
        local,
        recall,
        prior.sections.messages ?? [],
        !interactive,
        !interactive || !prior.settled,
        waited || (settled && recall?.ready !== false)
      )
    );

    const related = local.filter(isRelated);
    if (related.length)
      sections.push({
        id: 'related',
        title: t('recall.related'),
        items: holdRows(prior.sections.related ?? [], related, tab === 'all' ? 3 : 20),
      });
    if (directoryOnly) sections.push(directoryOnly);
    return sections;
  }, [
    interactive,
    messages,
    pageId,
    people,
    prior,
    recall,
    searchText,
    settled,
    source,
    t,
    tab,
    waited,
  ]);
  const visibleSections = useMemo(
    () => (chatStart ? [buildStartChatSection(chatStart, t)] : resultSections),
    [chatStart, resultSections, t]
  );
  const visibleItems = useMemo(
    () => visibleSections.flatMap((section) => section.items),
    [visibleSections]
  );
  const pin = !!searchText && !page && !chatStart;
  const target = highlight.id ?? (pin ? prior.target : undefined);
  const rowIds = visibleItems.map((item) => item.id);
  const selectedIndex =
    pin && target
      ? rowIds.indexOf(target)
      : getCommandPaletteHighlightIndex(rowIds, target, highlight.index);
  const selectedItem = visibleItems[selectedIndex];
  useLayoutEffect(() => {
    if (!pin) return;
    held.current = {
      sections: Object.fromEntries(
        visibleSections.map(({ id, items }) => [id, items.map((item) => item.id)])
      ),
      target: prior.target ?? visibleItems[0]?.id,
      index: selectedIndex < 0 ? prior.index : selectedIndex,
      settled,
    };
  }, [pin, prior, selectedIndex, settled, visibleItems, visibleSections]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // A page's highlighted choice shows what it would do (the Theme page: the theme), taken back
  // as the highlight moves on, the page closes or the palette goes. A row that typed text finds
  // on the first list shows nothing: the highlight lands there without the person's doing.
  const preview = pageId
    ? source.pages[pageId].items.find((choice) => choice.id === selectedItem?.id)?.preview
    : undefined;
  useEffect(() => preview?.(), [preview]);

  const startOver = () => {
    setHighlight({ index: 0 });
    held.current = { sections: {}, index: 0 };
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  };

  const chooseTab = (nextTab: CommandPaletteTab) => {
    if (startingRef.current) return;
    setChatStart(undefined);
    setTab(nextTab);
    startOver();
  };

  const changeQuery = (next: string) => {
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
  const openPage = (id: CommandPalettePageId, row: Highlight) => {
    const current = source.pages[id].items.find((choice) => choice.current === true);
    setPage({ id, query, highlight: row });
    setQuery('');
    // Without a choice in effect, the index puts the highlight on the first one.
    setHighlight({ id: current?.id, index: 0 });
    navigatingRef.current = false;
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  };

  /** Closes the page: the tabs, the text and the highlighted row are as they were. */
  const goBack = () => {
    if (!page) return;
    setQuery(page.query);
    setHighlight(page.highlight);
    setPage(undefined);
    navigatingRef.current = false;
  };

  const handleSelect = (item: ExecutableCommandPaletteItem) => {
    if (item.kind === 'start-chat') {
      void confirmChat();
      return;
    }
    if (item.kind === 'user' && item.startChat) {
      // The person gets an invite, so the palette asks first. Their row keeps the highlight for
      // when the person goes back.
      setHighlight({ id: item.id, index: visibleItems.indexOf(item) });
      setChatStart({ person: item, state: 'asking' });
      return;
    }
    if (item.kind === 'action' && item.page) {
      openPage(item.page, { id: item.id, index: visibleItems.indexOf(item) });
      return;
    }
    if (item.kind === 'action' && (item.keepOpen || (page && item.current !== undefined))) {
      // The palette stays open on the row, which shows its new state or check mark.
      setHighlight({ id: item.id, index: visibleItems.indexOf(item) });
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
        selectedIndex < 0 ? Math.min(prior.index, count) - Number(step > 0) : selectedIndex;
      const next = (from + step + count) % count;
      setHighlight({ id: visibleItems[next]?.id, index: next });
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
    if (plainTab && !event.shiftKey && (page || tab === COMMAND_PALETTE_TABS.at(-1))) {
      const dialog = event.currentTarget.closest('[role="dialog"]');
      const selector = '[data-dialog-notice-slot] button:not(:disabled)';
      const noticeButton =
        dialog?.querySelector<HTMLButtonElement>(selector) ??
        dialog?.parentElement?.querySelector<HTMLButtonElement>(selector);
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
          sections={visibleSections}
          selectedItemId={selectedItem?.id}
          onHighlight={(itemId) => {
            // The question's row must not take the person's highlight away.
            if (chatStart || highlight.id === itemId) return;
            setHighlight({
              id: itemId,
              index: visibleItems.findIndex((item) => item.id === itemId),
            });
          }}
          onSelect={handleSelect}
        />
        {visibleSections.length === 0 && (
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
          {getResultCountLabel(visibleSections, t)}
        </span>
      </div>
    </div>
  );
}
