import { Avatar, Icon, Icons, Spinner, Text, type IconSrc } from 'folds';
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { type TFunction } from 'i18next';
import { UnreadBadge } from '../ui/UnreadBadge';
import { ownDirectionLine, revealDirectionControls } from '../ui/directional';
import { ShortcutKeys } from '../shortcuts/ShortcutKeys';
import { UserAvatar } from '../avatars/UserAvatar';
import { nameInitials } from '../lib/common';
import { isIOS } from '../lib/user-agent';
import { useRelativeTime } from '../i18n/useRelativeTime';
import {
  ensureThreadSummaryStateLoaded,
  isThreadSummaryStateLoaded,
} from '../event-store/threads/threadSummaryState';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { useInitializeShownThread } from '../threads/useInitializeShownThread';
import { makeHighlightRegex } from '../search/highlightRegex';
import type { CommandPaletteMarks } from './commandPaletteSearch';
import type { TextRange } from '../lib/fuzzyMatch';
import {
  getPaletteThreadOrigin,
  isMessageSearchAction,
  type CommandPaletteActionItem,
  type CommandPaletteItem,
  type CommandPaletteMessageItem,
  type CommandPaletteSectionId,
  type CommandPaletteStartChatItem,
  type CommandPaletteThreadItem,
  type CommandPaletteUserItem,
} from './commandPaletteTypes';
import * as css from './CommandPalette.css';

/** A line or notice in a section, such as its loading state or why some rooms are missing. */
export type CommandPaletteListNote = {
  id: string;
  text: ReactNode;
};

export type CommandPaletteListSection = {
  id: CommandPaletteSectionId | 'related' | 'directory-users';
  title: string;
  items: CommandPaletteItem[];
  /** What to mark in each row that matched typed text, by row ID. */
  marks?: ReadonlyMap<string, CommandPaletteMarks>;
  /** Lines after the rows, so rows already shown stay where they are when one appears. */
  trailingNotes?: CommandPaletteListNote[];
  /** More rows may still arrive: a spinner beside the title. */
  busy?: boolean;
  /** Leading recently visited rows promoted above the rest while nothing is typed. */
  recentVisits?: { count: number; recentLabel: string; otherLabel: string };
};

export const countPaletteMatches = ({ items }: CommandPaletteListSection): number =>
  items.filter((item) => !isMessageSearchAction(item)).length;

type CommandPaletteListProps = {
  id: string;
  label: string;
  sections: readonly CommandPaletteListSection[];
  selectedItemId?: string;
  selectedIndex?: number;
  scrollRef?: RefObject<HTMLDivElement | null>;
  /** What the person asked to list; another one lets a resting mouse click its new row. */
  listed?: string;
  onSelect: (item: CommandPaletteItem) => void;
  onHighlight: (itemId: string) => void;
};

export const getCommandPaletteOptionId = (listId: string, itemId: string): string =>
  listId + '-' + encodeURIComponent(itemId);

const getItemTitle = (item: CommandPaletteItem, t: TFunction): string => {
  switch (item.kind) {
    case 'action':
      return item.title;
    case 'room':
    case 'space':
      return revealDirectionControls(item.name);
    case 'user':
      return item.typedId
        ? t('commandPalette.peopleSearch.messageUserId', { userId: item.userId })
        : item.displayName;
    case 'start-chat':
      return t('commandPalette.startChat.title', { name: item.displayName });
    case 'thread':
      return item.summaryText;
    case 'message':
      return item.senderName;
    case 'more-messages':
      return t('commandPalette.messageSearch.showMore');
    case 'search-page':
      return item.term;
  }
};

const getItemDescription = (item: CommandPaletteItem, t: TFunction): string | undefined => {
  switch (item.kind) {
    case 'action':
      return item.description;
    case 'room':
    case 'space':
      return revealDirectionControls(item.topic ?? item.canonicalAlias ?? '') || undefined;
    case 'user':
      // A typed ID is the title already; under it goes the name its profile has, if any.
      if (item.typedId) return item.displayName === item.localpart ? undefined : item.displayName;
      return item.userId;
    case 'start-chat':
      return t('commandPalette.startChat.description', { userId: item.userId });
    case 'thread':
      return revealDirectionControls(item.roomName);
    case 'message':
      return item.snippet;
    default:
      return undefined;
  }
};

const getItemIcon = (item: CommandPaletteItem): IconSrc => {
  switch (item.kind) {
    case 'action':
      return item.icon ?? Icons.Terminal;
    case 'thread':
      return item.isResolved ? Icons.Check : Icons.Message;
    case 'room':
      return Icons.Hash;
    case 'space':
      return Icons.Space;
    case 'message':
      return Icons.Message;
    default:
      return Icons.Search;
  }
};

/** The snippet with each word the server matched marked. */
const markMatches = (text: string, highlights: readonly string[]): ReactNode => {
  const pattern = makeHighlightRegex([...highlights]);
  if (!pattern) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (match[0].length === 0) continue;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <mark key={start} className={css.Match}>
        {match[0]}
      </mark>
    );
    last = start + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
};

/** A field of a row as the search read it, and the ranges of it that matched typed text. */
type MarkedField = { text: string; ranges: readonly TextRange[] | undefined };

/** The field a row's title shows, where it shows one. */
const getTitleField = (
  item: CommandPaletteItem,
  marks: CommandPaletteMarks
): MarkedField | undefined => {
  switch (item.kind) {
    case 'action':
      return { text: item.title, ranges: marks.title };
    case 'room':
    case 'space':
      return { text: item.name, ranges: marks.name };
    case 'user':
      // A typed ID's title is a sentence about the ID.
      return item.typedId ? undefined : { text: item.displayName, ranges: marks.displayName };
    case 'thread':
      return { text: item.summaryText, ranges: marks.summaryText };
    default:
      return undefined;
  }
};

/** The field the line under a row's title shows, where it shows one. */
const getDescriptionField = (
  item: CommandPaletteItem,
  marks: CommandPaletteMarks
): MarkedField | undefined => {
  switch (item.kind) {
    case 'action':
      return item.description === undefined
        ? undefined
        : { text: item.description, ranges: marks.description };
    case 'room':
    case 'space':
      if (item.topic) return { text: item.topic, ranges: marks.topic };
      return item.canonicalAlias
        ? { text: item.canonicalAlias, ranges: marks.canonicalAlias }
        : undefined;
    case 'user':
      return item.typedId ? undefined : { text: item.userId, ranges: marks.userId };
    case 'thread':
      return { text: item.roomName, ranges: marks.roomName };
    default:
      return undefined;
  }
};

/**
 * Mark the ranges only when `shown` is the text the search read. Titles revealed before this
 * step may differ and get no marks. For Recall messages, reveal controls after taking slices
 * at the original offsets, so the displayed expansion cannot displace the marks.
 */
const markField = (shown: string, field?: MarkedField, message = false): ReactNode => {
  const display = message ? revealDirectionControls : (text: string) => text;
  if (!field?.ranges?.length || field.text !== shown) return display(shown);
  const parts: ReactNode[] = [];
  let last = 0;
  field.ranges.forEach(([start, end]) => {
    if (start > last) parts.push(display(shown.slice(last, start)));
    parts.push(
      <mark key={start} className={message ? css.Match : css.TitleMatch} data-match="">
        {display(shown.slice(start, end))}
      </mark>
    );
    last = end;
  });
  if (last < shown.length) parts.push(display(shown.slice(last)));
  return parts;
};

type PersonItem = CommandPaletteUserItem | CommandPaletteStartChatItem;

const isPerson = (item: CommandPaletteItem): item is PersonItem =>
  item.kind === 'user' || item.kind === 'start-chat';

/** A person's picture, or the first letter of their name in their color. */
function PersonAvatar({ item }: { item: PersonItem }) {
  return (
    <Avatar size="300" radii="Pill">
      <UserAvatar
        userId={item.userId}
        src={item.avatarUrl}
        alt=""
        renderFallback={() => (
          <Text as="span" size="L400">
            {nameInitials(item.displayName)}
          </Text>
        )}
      />
    </Avatar>
  );
}

function SectionNote({ note }: { note: CommandPaletteListNote }) {
  return (
    <div className={css.Note} role="presentation" data-note={note.id}>
      {note.text}
    </div>
  );
}

function MessageTime({ timestamp }: { timestamp: number }) {
  const label = useRelativeTime(timestamp, 'compact');
  return (
    <time className={css.RowTime} dateTime={new Date(timestamp).toISOString()}>
      {label}
    </time>
  );
}

function MessageRowText({ item }: { item: CommandPaletteMessageItem }) {
  const { t } = useTranslation();
  const thread =
    item.threadName === undefined
      ? undefined
      : item.threadName || t('commandPalette.messageSearch.thread');
  const location = (
    <span className={css.RowPlace}>
      <bdi>{revealDirectionControls(item.roomName)}</bdi>
      {thread !== undefined && (
        <>
          {' '}
          › <bdi>{revealDirectionControls(thread)}</bdi>
        </>
      )}
    </span>
  );
  const namedThread = !!item.threadName;
  return (
    <span className={css.RowText}>
      <span className={css.RowHeading}>
        <span className={css.RowTitle} {...ownDirectionLine}>
          {item.senderName}
        </span>
        {!namedThread && location}
        {item.related && <span className={css.Tag}>{t('recall.related')}</span>}
        <MessageTime timestamp={item.timestamp} />
      </span>
      <span className={css.RowDescription} {...ownDirectionLine}>
        {item.ranges
          ? markField(item.snippet, { text: item.snippet, ranges: item.ranges }, true)
          : markMatches(revealDirectionControls(item.snippet), item.highlights)}
      </span>
      {namedThread && location}
    </span>
  );
}

/** The aria-checked of an action row: its state when it flips something, else whether it is the current choice. */
const getChecked = (item: CommandPaletteItem): boolean | undefined => {
  if (item.kind !== 'action') return undefined;
  if (item.state !== undefined) return item.state === 'on';
  return item.current;
};

/** What an action row shows before its enter mark: keys, state, a check and a chevron. */
function ActionRowEnd({ item }: { item: CommandPaletteActionItem }) {
  const { t } = useTranslation();
  if (!item.shortcut && !item.state && !item.current && !item.page) return null;
  return (
    <span className={css.RowEnd}>
      {item.shortcut && <ShortcutKeys id={item.shortcut} />}
      {item.state && (
        <span className={css.RowState} data-row-state={item.state}>
          {t(item.state === 'on' ? 'commandPalette.state.on' : 'commandPalette.state.off')}
        </span>
      )}
      {item.current && (
        <span aria-hidden="true" data-row-current="">
          <Icon size="200" src={Icons.Check} />
        </span>
      )}
      {item.page && (
        <span aria-hidden="true" data-row-page="">
          <Icon size="200" src={Icons.ChevronRight} data-directional />
        </span>
      )}
    </span>
  );
}

const NO_MARKS: CommandPaletteMarks = {};

/** Only a rendered fallback hydrates titles or warms its thread. */
function ShownThreadTitle({ item, title }: { item: CommandPaletteThreadItem; title: ReactNode }) {
  const { roomId, threadId } = item;
  const sessionId = useActiveSession()?.sessionId;
  const shown = useInitializeShownThread(roomId, threadId);
  useEffect(() => {
    if (sessionId && !isThreadSummaryStateLoaded(sessionId, roomId))
      void ensureThreadSummaryStateLoaded(sessionId, roomId);
  }, [roomId, sessionId]);
  return <span ref={shown}>{title}</span>;
}

function ItemText({
  item,
  marks = NO_MARKS,
}: {
  item: CommandPaletteItem;
  marks?: CommandPaletteMarks;
}) {
  const { t } = useTranslation();
  if (item.kind === 'message') return <MessageRowText item={item} />;
  if (item.kind === 'search-page') {
    return (
      <span className={css.RowText}>
        <span className={css.RowTitle}>{t('commandPalette.messageSearch.seeAll')}</span>
        <span className={css.RowDescription}>
          {t('commandPalette.messageSearch.seeAllDescription')}
        </span>
      </span>
    );
  }
  const description = getItemDescription(item, t);
  const title = markField(getItemTitle(item, t), getTitleField(item, marks));
  return (
    <span className={css.RowText}>
      <span className={css.RowHeading}>
        <span
          className={css.RowTitle}
          data-palette-title
          {...ownDirectionLine}
          lang={item.kind === 'action' ? item.lang : undefined}
        >
          {item.kind === 'thread' &&
          item.isFallbackSummary &&
          item.recentVisitRank !== undefined ? (
            <ShownThreadTitle item={item} title={title} />
          ) : (
            title
          )}
        </span>
        {item.kind === 'action' && item.tag && <span className={css.Tag}>{item.tag}</span>}
        {item.kind === 'space' && <span className={css.Tag}>{t('commandPalette.space')}</span>}
        {item.kind === 'thread' && item.isResolved && (
          <span className={css.Tag}>{t('thread.resolved')}</span>
        )}
        {isPerson(item) && item.isAgent && (
          <span className={css.Tag}>{t('threadActions.agent')}</span>
        )}
      </span>
      {description && (
        <span className={css.RowDescription} {...ownDirectionLine}>
          {markField(description, getDescriptionField(item, marks))}
        </span>
      )}
    </span>
  );
}

export function CommandPaletteList({
  id,
  label,
  sections,
  selectedItemId,
  selectedIndex,
  scrollRef,
  listed,
  onSelect,
  onHighlight,
}: CommandPaletteListProps) {
  const ios = isIOS();
  const selectedRef = useRef<HTMLDivElement>(null);
  const mouse = useRef<{ id?: string; x: number; y: number }>(undefined);
  const follow = useRef<{ id?: string; index?: number; manual: boolean }>({ manual: false });
  useEffect(() => {
    const previous = follow.current;
    const changed = previous.id !== selectedItemId;
    if (changed) previous.manual = false;
    if (
      changed ||
      (!previous.manual &&
        previous.index !== undefined &&
        selectedIndex !== undefined &&
        selectedIndex !== previous.index)
    )
      selectedRef.current?.scrollIntoView({ block: 'nearest' });
    previous.id = selectedItemId;
    previous.index = selectedIndex;
  }, [selectedItemId, selectedIndex]);
  useEffect(() => {
    if (mouse.current) mouse.current.id = undefined;
  }, [listed]);

  useEffect(() => {
    const viewport = scrollRef?.current;
    if (!viewport) return undefined;
    const controller = new AbortController();
    const options = { signal: controller.signal, passive: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      clearTimeout(timer);
      timer = undefined;
      // Keep the coordinates so a scroll cannot move the resting mouse highlight.
      if (mouse.current) mouse.current.id = undefined;
    };
    const track = (event: Event) => {
      if ((event.type === 'scroll' || event.type === 'scrollend') && timer === undefined) return;
      if (
        event.type === 'pointerdown' &&
        !(event.target instanceof Element && event.target.closest('[role=scrollbar]'))
      )
        return;
      // Only manual input opts out, not the scroll events from revealing a row.
      if (event.type !== 'scroll' && event.type !== 'scrollend') follow.current.manual = true;
      end();
      if (event.type !== 'scrollend') timer = setTimeout(end, 150);
    };
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'scroll', 'scrollend'])
      viewport.addEventListener(type, track, options);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [scrollRef]);

  return (
    <div id={id} role="listbox" aria-label={label}>
      {sections.map((section) => {
        const count = countPaletteMatches(section);
        const recentVisits =
          section.recentVisits && section.recentVisits.count > 0 ? section.recentVisits : undefined;
        const recentSubgroupId = `${id}-${section.id}-recent`;
        return (
          <div
            key={section.id}
            className={css.Group}
            role="group"
            aria-labelledby={id + '-' + section.id}
            aria-busy={section.busy || undefined}
            data-section={section.id}
          >
            <div id={id + '-' + section.id} className={css.GroupTitle} role="presentation">
              {section.title}
              {count > 0 && (
                <span className={css.GroupCount} aria-hidden="true">
                  {count}
                </span>
              )}
              {section.busy && <Spinner size="50" variant="Secondary" />}
            </div>
            {recentVisits && (
              <div
                id={recentSubgroupId}
                className={css.SubGroupTitle}
                role="presentation"
                data-subgroup="recent"
              >
                <Icon size="50" src={Icons.RecentClock} aria-hidden="true" />
                <span>{recentVisits.recentLabel}</span>
              </div>
            )}
            {section.items.flatMap((item, index) => {
              const isSelected = selectedItemId === item.id;
              const row = (
                // Keyboard activation belongs to the combobox, which retains DOM focus.
                // eslint-disable-next-line jsx-a11y/click-events-have-key-events
                <div
                  // Only the iOS touch guard needs a new node when a thread's source changes.
                  key={
                    ios && item.kind === 'thread'
                      ? `${item.id}:${getPaletteThreadOrigin(item)}`
                      : item.id
                  }
                  id={getCommandPaletteOptionId(id, item.id)}
                  ref={isSelected ? selectedRef : undefined}
                  role="option"
                  aria-selected={isSelected}
                  aria-checked={getChecked(item)}
                  aria-describedby={
                    recentVisits && index < recentVisits.count ? recentSubgroupId : undefined
                  }
                  tabIndex={-1}
                  className={css.Row}
                  data-item-id={item.id}
                  data-kind={item.kind}
                  data-thread-room={item.kind === 'thread' ? item.roomId : undefined}
                  data-thread-root={item.kind === 'thread' ? item.threadId : undefined}
                  data-selected={isSelected}
                  data-resolved={item.kind === 'thread' && item.isResolved ? 'true' : undefined}
                  onPointerMove={({ pointerType, clientX: x, clientY: y }) => {
                    const at = mouse.current;
                    if (pointerType !== 'mouse' || (at && at.x === x && at.y === y)) return;
                    mouse.current = { id: item.id, x, y };
                    onHighlight(item.id);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    const at = mouse.current;
                    const pointer = (event?.nativeEvent as PointerEvent | undefined)?.pointerType;
                    if (
                      event?.detail &&
                      (!pointer || pointer === 'mouse') &&
                      at?.id &&
                      at.id !== item.id &&
                      // Click coordinates can lose the fractional part of pointer coordinates.
                      Math.floor(at.x) === Math.floor(event.clientX) &&
                      Math.floor(at.y) === Math.floor(event.clientY)
                    )
                      return;
                    onSelect(item);
                  }}
                >
                  {isPerson(item) ? (
                    <span className={css.RowAvatar} aria-hidden="true">
                      <PersonAvatar item={item} />
                    </span>
                  ) : (
                    <span className={css.RowIcon} aria-hidden="true">
                      <Icon size="200" src={getItemIcon(item)} />
                    </span>
                  )}
                  <ItemText item={item} marks={section.marks?.get(item.id)} />
                  {(item.kind === 'room' || item.kind === 'space') &&
                    item.unreadCount !== undefined && (
                      <UnreadBadge highlight={!!item.unreadHighlight} count={item.unreadCount} />
                    )}
                  {item.kind === 'action' && <ActionRowEnd item={item} />}
                  <span className={css.RowEnter} aria-hidden="true">
                    ↵
                  </span>
                </div>
              );
              if (recentVisits && index === recentVisits.count) {
                // Keep options keyed as siblings even when the recent divider changes position.
                return [
                  <div
                    key={`${recentSubgroupId}-other`}
                    className={`${css.SubGroupTitle} ${css.SubGroupDivider}`}
                    role="presentation"
                    data-subgroup="other"
                  >
                    <span>{recentVisits.otherLabel}</span>
                  </div>,
                  row,
                ];
              }
              return row;
            })}
            {section.trailingNotes?.map((note) => (
              <SectionNote key={note.id} note={note} />
            ))}
          </div>
        );
      })}
    </div>
  );
}
