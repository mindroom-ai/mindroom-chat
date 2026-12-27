import React, {
  ComponentPropsWithoutRef,
  KeyboardEvent,
  MouseEventHandler,
  ReactElement,
  ReactNode,
  SyntheticEvent,
  useState,
  useEffect,
  useContext,
  type JSX,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import {
  type DOMNode,
  HTMLReactParserOptions,
  attributesToProps,
  domToReact,
} from 'html-react-parser';
import { isTag, isText } from 'domhandler';
import type { ChildNode, Element } from 'domhandler';
import {
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import type { IntermediateRepresentation, Opts as LinkifyOpts } from 'linkifyjs';
import { Avatar, Icon, Icons, Text, config, toRem } from 'folds';
import { UserAvatar } from '../../avatars/UserAvatar';
import * as css from '../../rich-text/CustomHtml.css';
import * as footnoteCss from '../../rich-text/Footnote.css';
import * as taskListCss from '../../rich-text/TaskList.css';
import * as disclosureCss from './RevealDetails.css';
import { renderCustomHtmlElement } from './customHtmlRenderers';
import { getPasteMarkerFromNode } from '../pasteAttachments';
import { PasteMarkerBadge } from './PasteMarkerBadge';
import { InlineImage } from './InlineImage';
import { renderRoomMentions } from './roomMentions';
import {
  isUnavailableReference,
  renderMatrixIdReferences,
  type MatrixReferenceContext,
  type MatrixReferenceOptions,
} from './matrixIdReferences';
import { formatMessageTimeLabel, formatMessageTimeStamp, getMessageTimeParts } from '../Time';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { useSettingValue } from '../../preferences/useSettingValue';
import { settingsAtom } from '../../preferences/settings';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { MermaidBlock } from './MermaidBlock';
import { renderTextWithMatrixMath } from '../../rich-text/matrixMath';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import { getCodeBlockLanguage } from '../../rich-text/code/codeBlockLanguage';
import { FootnoteItem, FootnoteLink } from '../../rich-text/Footnote';
import { customHtmlSanitizerPolicy, isFootnoteHref, isFootnoteId } from '../../rich-text/sanitize';
import { LinkFaviconContext } from '../../rich-text/MessageLink';
import { CheckedMessageLink } from '../../rich-text/CheckedMessageLink';
import { MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import { Callout } from '../../rich-text/Callout';
import { extractCallout } from '../../rich-text/extractCallout';
import { TaskListItem, extractTaskListItem, hasTaskListMarker } from '../../rich-text/TaskList';
import {
  displayAddress,
  linkTextMisleads,
  stripBidiControls,
} from '../../rich-text/linkDestination';
import { revealDirectionControls } from '../../ui/directional';
import { containsSpoiler } from '../../rich-text/linkFaviconPolicy';
import { getCanonicalAliasRoomId } from '../../matrix/matrix';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { getMemberAvatarMxc, getSenderName } from '../../matrix/room';
import { EMOJI_PATTERN, createInsideUrlTest, isExplicitWebUrl } from '../../lib/regex';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useMemberDisplayName } from '../../matrix/hooks/useMemberDisplayName';
import { WithKatex } from '../../rich-text/lazyKatex';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import {
  getNoticeTitle,
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
} from '../../event-store/threads/threadBundledPreviews';
import { useThreadSummaryStateMap } from '../../event-store/threads/threadSummaryState';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from '../../matrix/matrix-to';

// Renders `org.matrix.custom.html` message bodies as React: html-react-parser options that
// style the Matrix formatting tags, render mentions, spoilers, math, code blocks and emoji,
// link URLs in text, and hand tables, Matrix math and MindRoom blocks to the MindRoom renderers.

/** Links that leave the app open in a new tab and do not hand it their opener. */
const NEW_TAB_LINK = { rel: 'noreferrer noopener', target: '_blank' } as const;

/** Linkify options for message text: links with a scheme, or starting with `www.`. */
export const LINKIFY_OPTS: LinkifyOpts = {
  ...NEW_TAB_LINK,
  defaultProtocol: 'https',
  ignoreTags: ['a'],
  // A bare domain such as `example.com` stays text.
  validate: {
    url: (value: string) => isExplicitWebUrl(value) || /^(?:ftp|mailto|magnet):/i.test(value),
  },
};

type StyledText = Array<string | JSX.Element>;

const toGlobal = (regex: RegExp): RegExp =>
  new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);

const hasNonEmptyMatch = (text: string, regex: RegExp): boolean => {
  for (const match of text.matchAll(toGlobal(regex))) {
    if (match[0] !== '') return true;
  }
  return false;
};

/** Emoji in `text`, outside URLs, scaled up to match the text around them. */
const scaleEmoji = (
  text: string,
  offset: number,
  insideUrl: (index: number) => boolean
): StyledText => {
  const output: StyledText = [];
  let cursor = 0;
  for (const match of text.matchAll(new RegExp(EMOJI_PATTERN, 'g'))) {
    const index = match.index ?? 0;
    if (insideUrl(offset + index)) continue;
    if (index > cursor) output.push(text.slice(cursor, index));
    output.push(
      <span key={`emoji-${offset + index}`} className={css.Emoticon()}>
        {match[0]}
      </span>
    );
    cursor = index + match[0].length;
  }
  if (cursor < text.length) output.push(text.slice(cursor));
  return output;
};

/** Text with scaled emoji and the search matches of `highlightRegex` marked. */
const renderStyledText = (text: string, highlightRegex?: RegExp): StyledText => {
  const insideUrl = createInsideUrlTest(text);
  if (!highlightRegex) return scaleEmoji(text, 0, insideUrl);
  const output: StyledText = [];
  let cursor = 0;
  for (const match of text.matchAll(toGlobal(highlightRegex))) {
    const index = match.index ?? 0;
    if (match[0] === '') continue;
    output.push(...scaleEmoji(text.slice(cursor, index), cursor, insideUrl));
    output.push(
      <span key={`highlight-${index}`} className={css.highlightText}>
        {scaleEmoji(match[0], index, insideUrl)}
      </span>
    );
    cursor = index + match[0].length;
  }
  output.push(...scaleEmoji(text.slice(cursor), cursor, insideUrl));
  return output;
};

/**
 * Message text with its `$math$` and `$$math$$` rendered, emoji scaled, search matches marked and
 * URLs linked (unless `linkify` is false). Text in backticks stays as written. Bidirectional
 * controls show as code points (`<U+202E>`), so the text reads in the order it holds; Copy Text
 * copies the message as it is.
 */
export const renderTextWithLatex = (
  text: string,
  params: {
    linkify?: boolean;
    linkifyOpts?: LinkifyOpts;
    highlightRegex?: RegExp;
    keyPrefix?: string;
    roomMention?: boolean;
    matrixReferences?: MatrixReferenceContext;
    noninteractive?: boolean;
  }
): ReactNode => {
  const shown = revealDirectionControls(text);
  if (params.noninteractive) return renderStyledText(shown, params.highlightRegex);
  const { roomMention, matrixReferences, linkifyOpts = LINKIFY_OPTS } = params;
  const render = () =>
    renderTextWithMatrixMath(shown, {
      ...params,
      linkifyOpts,
      renderStyledText,
      renderProse: matrixReferences
        ? (source, start, end, renderText) =>
            renderProseWithMatrixReferences(
              source,
              start,
              end,
              (from, to) =>
                roomMention
                  ? renderRoomMentions(source, from, to, renderText)
                  : renderText(source.slice(from, to)),
              matrixReferences
            )
        : roomMention
          ? renderRoomMentions
          : undefined,
    });
  // Only text with a dollar sign can hold math, which typesets once KaTeX has loaded.
  return shown.includes('$') ? <WithKatex render={render} /> : render();
};

/** Props for a mention link: it opens in a new tab unless the click handler handles it. */
export const makeMentionCustomProps = (
  handleMentionClick?: MouseEventHandler<HTMLElement>
): ComponentPropsWithoutRef<'a'> => ({ ...NEW_TAB_LINK, onClick: handleMentionClick });

export const renderProseWithMatrixReferences = (
  source: string,
  start: number,
  end: number,
  renderText: (start: number, end: number) => StyledText,
  context: MatrixReferenceContext
): StyledText => {
  const props = makeMentionCustomProps(context.handleMentionClick);
  return renderMatrixIdReferences(source, start, end, renderText, context, (href, options) =>
    renderMatrixMention(context.client, context.roomId, href, props, undefined, false, options)
  );
};

const roomName = (mx: MatrixClient, roomIdOrAlias: string): string => {
  const roomId = roomIdOrAlias.startsWith('#')
    ? getCanonicalAliasRoomId(mx, roomIdOrAlias)
    : roomIdOrAlias;
  const room = roomId ? mx.getRoom(roomId) : undefined;
  return revealDirectionControls(room?.name ? `#${room.name}` : roomIdOrAlias);
};

/**
 * The name of a mentioned user, as `@display name` once the room knows them, else their ID. A room
 * that loads its members lazily may not know them yet (an agent that has not spoken): the name then
 * follows as soon as the members arrive. The name is the one the room shows for their messages
 * (`getMemberDisplayName`: without direction controls, with the ID after a name that held some);
 * an ID comes from the link, which can name any ID, so it shows its controls as code points.
 */
function UserMentionName({
  client,
  room,
  userId,
}: {
  client: MatrixClient;
  room: Room | null;
  userId: string;
}) {
  const name = useMemberDisplayName(client, room, userId);
  return <>{name ? `@${name}` : revealDirectionControls(userId)}</>;
}

/** Both labeled permalinks and auto pills belong to the nearest message link host. */
function MessageEventLink({ children, href, ...props }: ComponentPropsWithoutRef<'a'>) {
  const host = useContext(MessageLinkHostContext);
  return (
    <a {...props} href={href} data-message-link={host}>
      {children}
    </a>
  );
}

const unredactedSummary = (room: Room | null, info: ThreadSummaryInfo | undefined) => {
  if (!room || !info) return undefined;
  if (
    (info.eventId && isKnownRedactedEventId(room, info.eventId)) ||
    (info.replacingEventId && isKnownRedactedEventId(room, info.replacingEventId))
  )
    return undefined;
  return info;
};

export const getMessageLinkThreadTitle = (
  room: Room,
  rootId: string,
  thread: Thread | null | undefined,
  rootEvent: MatrixEvent | undefined,
  shared?: ThreadSummaryInfo
) => {
  const infos = [unredactedSummary(room, shared)];
  const collect = (event: MatrixEvent) => {
    const info = getNoticeTitle(room, rootId, event, true);
    if (info) infos.push(info);
  };
  const events = thread?.events;
  const timeline = thread?.timeline;
  if (events !== timeline) events?.forEach(collect);
  timeline?.forEach(collect);
  const bundledTitle = rootEvent && getBundledThreadPreviews(room, rootEvent).title;
  if (bundledTitle) collect(bundledTitle);
  if (thread?.replyToEvent) collect(thread.replyToEvent);
  return pickLatestThreadSummaryInfo(...infos)?.summaryText?.trim();
};

function ThreadStarterAvatar({
  client,
  room,
  userId,
}: {
  client: MatrixClient;
  room: Room;
  userId: string;
}) {
  const authenticated = useMediaAuthentication();
  const mxc = getMemberAvatarMxc(room, userId);
  const src = mxc
    ? (mxcUrlToHttp(client, mxc, authenticated, 32, 32, 'crop') ?? undefined)
    : undefined;
  return (
    <Avatar
      aria-hidden
      className={css.ThreadMessageLinkLeading}
      style={{
        borderRadius: `calc(${config.radii.R300} / 2)`,
        marginInline: `${toRem(1)} calc(${config.space.S100} - ${toRem(1)})`,
      }}
    >
      <UserAvatar
        userId={userId}
        src={src}
        alt=""
        renderFallback={() => <Icon size="50" src={Icons.User} filled />}
      />
    </Avatar>
  );
}

function ExactMessageLabel({ room, sender, ts }: { room: Room; sender?: string; ts?: number }) {
  const { t, i18n } = useTranslation();
  const [hour24Clock] = useHour24Clock();
  const dateFormatString = useSettingValue(settingsAtom, 'dateFormatString');
  const format = { hour24Clock, dateFormatString, language: i18n.language };
  const name =
    sender &&
    (typeof room.getMember === 'function' && typeof room.membersLoaded === 'function'
      ? getSenderName(room, sender)
      : sender);
  return (
    <>
      {name && <bdi dir="auto">{revealDirectionControls(name)}</bdi>}
      {ts !== undefined && (
        <>
          {name && '\u00a0·\u00a0'}
          <bdi dir="auto" title={formatMessageTimeStamp(ts, format)}>
            {formatMessageTimeLabel(getMessageTimeParts(ts, format), t)}
          </bdi>
        </>
      )}
    </>
  );
}

/** An auto-labeled link names the thread if known, or the message's destination otherwise. */
function MessageLinkPill({
  client,
  viewedRoomId,
  roomIdOrAlias,
  eventId,
  href,
  anchorProps,
  exactMessage = false,
  fallbackText,
}: MatrixReferenceOptions & {
  client: MatrixClient;
  viewedRoomId: string | undefined;
  roomIdOrAlias: string;
  eventId: string;
  href: string;
  anchorProps: ComponentPropsWithoutRef<'a'>;
}) {
  const { t } = useTranslation();
  const sessionId = useActiveSession()?.sessionId;
  const isAlias = roomIdOrAlias.startsWith('#');
  const roomId = isAlias ? getCanonicalAliasRoomId(client, roomIdOrAlias) : roomIdOrAlias;
  const room = roomId ? client.getRoom(roomId) : null;
  const summaryMap = useThreadSummaryStateMap({
    roomId: roomId ?? '',
    sessionId: room ? sessionId : undefined,
  });
  const [, refresh] = useForceUpdate();
  useEffect(() => {
    if (!exactMessage || typeof room?.on !== 'function') return undefined;
    const redacted = (event: MatrixEvent) => {
      if (event.getAssociatedId?.() === eventId) refresh();
    };
    const changed = (_room: Room, ids: readonly string[]) => {
      if (ids.includes(eventId)) refresh();
    };
    room.on(RoomEvent.MyMembership, refresh);
    room.on(RoomEvent.Redaction, redacted);
    room.on(RoomEvent.KnownEventsChanged, changed);
    return () => {
      room.removeListener?.(RoomEvent.MyMembership, refresh);
      room.removeListener?.(RoomEvent.Redaction, redacted);
      room.removeListener?.(RoomEvent.KnownEventsChanged, changed);
    };
  }, [exactMessage, room, eventId, refresh]);

  const rootThread = room?.getThread?.(eventId);
  const indexedEvent = exactMessage
    ? (room?.findEventById?.(eventId) ?? rootThread?.rootEvent)
    : (rootThread?.rootEvent ?? room?.findEventById?.(eventId));
  useEffect(() => {
    if (!exactMessage || typeof indexedEvent?.on !== 'function') return undefined;
    let active = true;
    // Cache hydration can mutate the indexed event without emitting a room redaction.
    const onRedaction = () =>
      queueMicrotask(() => {
        if (active) refresh();
      });
    indexedEvent.on(MatrixEventEvent.BeforeRedaction, onRedaction);
    return () => {
      active = false;
      indexedEvent.removeListener?.(MatrixEventEvent.BeforeRedaction, onRedaction);
    };
  }, [exactMessage, indexedEvent, refresh]);
  if (
    exactMessage &&
    (!room ||
      !isJoinedRoom(room) ||
      isUnavailableReference(room, eventId, indexedEvent) ||
      (fallbackText === eventId && !rootThread && !indexedEvent))
  ) {
    return <>{fallbackText}</>;
  }
  const exactRoot =
    exactMessage &&
    (!!rootThread ||
      summaryMap.has(eventId) ||
      (!!indexedEvent?.isThreadRoot && !!getRootThreadBundle(indexedEvent)));
  const threadRootId =
    rootThread || exactRoot ? eventId : exactMessage ? undefined : indexedEvent?.threadRootId;
  const rootId = threadRootId ?? eventId;
  const sharedSummary = summaryMap.get(rootId);
  const liveThread = rootThread ?? (threadRootId ? room?.getThread?.(threadRootId) : undefined);
  const rootEvent =
    liveThread?.rootEvent ?? (rootId === eventId ? indexedEvent : room?.findEventById?.(rootId));
  const title =
    room &&
    (!exactMessage || exactRoot) &&
    getMessageLinkThreadTitle(room, rootId, liveThread, rootEvent, sharedSummary);
  const summaryText = title ? revealDirectionControls(title.trim()) : undefined;
  const place = room?.name
    ? `#${revealDirectionControls(room.name)}`
    : isAlias
      ? revealDirectionControls(roomIdOrAlias)
      : undefined;
  const threadLabel =
    summaryText ??
    (threadRootId && place ? t('sharedUi.messageLink.threadIn', { room: place }) : undefined);
  const starterId =
    threadLabel && typeof room?.getMember === 'function' ? rootEvent?.getSender?.() : undefined;
  const exactEvent = exactMessage && !exactRoot ? indexedEvent : undefined;
  const sender = exactEvent?.getSender?.();
  const ts = exactEvent?.getTs?.();
  const validTs =
    typeof ts === 'number' && Number.isFinite(new Date(ts).getTime()) ? ts : undefined;
  const hasExactLabel = !!sender || validTs !== undefined;
  const crossRoom = place && roomId !== viewedRoomId && (summaryText || exactMessage);
  return (
    <MessageEventLink
      href={href}
      {...anchorProps}
      className={classNames(
        css.Mention({ highlight: false }),
        css.MessageLinkPill,
        (threadLabel || hasExactLabel) && css.ThreadMessageLinkPill,
        anchorProps.className
      )}
      title={summaryText ? `${summaryText}\n${href}` : href}
    >
      {threadLabel ? (
        <>
          {room && starterId ? (
            <ThreadStarterAvatar client={client} room={room} userId={starterId} />
          ) : (
            <Icon
              size="50"
              src={Icons.Thread}
              aria-hidden
              className={css.ThreadMessageLinkLeading}
            />
          )}
          <bdi className={css.ThreadMessageLinkLabel} dir="auto">
            {threadLabel}
          </bdi>
        </>
      ) : hasExactLabel && room ? (
        <span className={css.ThreadMessageLinkLabel}>
          <ExactMessageLabel room={room} sender={sender} ts={validTs} />
        </span>
      ) : place ? (
        t('sharedUi.messageLink.messageIn', { room: place })
      ) : (
        t('sharedUi.messageLink.messageElsewhere')
      )}
      {crossRoom && (threadLabel || hasExactLabel) && (
        <span className={css.ThreadMessageLinkRoom}>
          {'\u00a0·\u00a0'}
          <bdi dir="auto">{place}</bdi>
        </span>
      )}
    </MessageEventLink>
  );
}

/**
 * A Matrix permalink as a mention: a user as `@display name` (the name in `viewedRoomId`), a
 * room as `#room name`, and a link to an event as a link that keeps its text (`content`) but
 * opens the event; without text of its own (a URL in plain text) it names the thread or room.
 * With `keepRoomLabel`, a link to a room keeps its text in the same way and still opens the room:
 * for a label its author wrote, or one that hides a spoiler, which the room's name would replace.
 * Mentions carry the ID in `data-mention-id`, an optional event in `data-mention-event-id`, and
 * optional routing servers in `data-mention-via`, for the
 * mention click handler. A user or room mention reads in its own direction (`dir="auto"`), so a
 * Matrix ID inside right-to-left text keeps its `@` or `#` in front. Undefined for other links.
 */
export const renderMatrixMention = (
  client: MatrixClient,
  viewedRoomId: string | undefined,
  href: string,
  customProps: ComponentPropsWithoutRef<'a'>,
  content?: ReactNode,
  keepRoomLabel = false,
  options?: MatrixReferenceOptions
): JSX.Element | undefined => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const room = viewedRoomId ? client.getRoom(viewedRoomId) : null;
    return (
      <a
        {...customProps}
        href={href}
        className={classNames(
          css.Mention({ highlight: client.getUserId() === userId }),
          customProps.className
        )}
        data-mention-id={userId}
        dir="auto"
      >
        <UserMentionName client={client} room={room} userId={userId} />
      </a>
    );
  }

  const eventLink = parseMatrixToRoomEvent(href);
  if (eventLink) {
    const anchorProps = {
      ...customProps,
      'data-mention-id': eventLink.roomIdOrAlias,
      'data-mention-event-id': eventLink.eventId,
      'data-mention-via': eventLink.viaServers?.join(',') || undefined,
    };
    return content === undefined ? (
      <MessageLinkPill
        client={client}
        viewedRoomId={viewedRoomId}
        roomIdOrAlias={eventLink.roomIdOrAlias}
        eventId={eventLink.eventId}
        href={href}
        anchorProps={anchorProps}
        {...options}
      />
    ) : (
      <MessageEventLink href={href} {...anchorProps}>
        {content}
      </MessageEventLink>
    );
  }

  const roomLink = parseMatrixToRoom(href);
  if (roomLink && keepRoomLabel && content !== undefined) {
    return (
      <a
        href={href}
        {...customProps}
        data-mention-id={roomLink.roomIdOrAlias}
        data-mention-via={roomLink.viaServers?.join(',') || undefined}
      >
        {content}
      </a>
    );
  }
  if (roomLink) {
    const roomId = roomLink.roomIdOrAlias.startsWith('#')
      ? getCanonicalAliasRoomId(client, roomLink.roomIdOrAlias)
      : roomLink.roomIdOrAlias;
    return (
      <a
        {...customProps}
        href={href}
        className={classNames(
          css.Mention({ highlight: !!roomId && roomId === viewedRoomId }),
          customProps.className
        )}
        data-mention-id={roomLink.roomIdOrAlias}
        data-mention-via={roomLink.viaServers?.join(',') || undefined}
        dir="auto"
      >
        {roomName(client, roomLink.roomIdOrAlias)}
      </a>
    );
  }
  return undefined;
};

/**
 * A linkify `render` option: Matrix permalinks become what `mentionRender` makes of them, other
 * links message links, with the site's icon when `showFavicons` is on.
 */
export const factoryRenderLinkifyWithMention =
  (
    mentionRender: (href: string) => JSX.Element | undefined,
    showFavicons = false
  ): ((ir: IntermediateRepresentation) => JSX.Element) =>
  ({ tagName, attributes, content }) => {
    const href: unknown = attributes.href;
    if (tagName === 'a' && typeof href === 'string' && testMatrixTo(href)) {
      const mention = mentionRender(href);
      if (mention) return mention;
    }
    return (
      <CheckedMessageLink {...attributesToProps(attributes)} showFavicon={showFavicons}>
        {stripBidiControls(content)}
      </CheckedMessageLink>
    );
  };

/** The text of DOM nodes as a reader sees it; links inside code count as their text. */
const textContent = (nodes: ChildNode[], passiveLinkLabel = false): string =>
  nodes
    .map((node) => {
      if (isText(node)) return node.data;
      if (!isTag(node)) return '';
      // In a passive peek the renderer uses image alt text, and a line break adds no DOM text.
      if (passiveLinkLabel && node.name === 'img') return node.attribs.alt ?? '';
      if (node.name === 'br') return passiveLinkLabel ? '' : '\n';
      return textContent(node.children, passiveLinkLabel);
    })
    .join('');

type CodeBlockProps = {
  /** The DOM children of the `<pre>`: usually one `<code>`, with the language in its class. */
  children?: ChildNode[];
  /** Parser options for a `<pre>` that holds formatted text rather than code. */
  opts?: HTMLReactParserOptions;
  /** Search matches to mark; a block with a match shows them instead of syntax colors. */
  highlightRegex?: RegExp;
};

/** Parser options that also show the direction controls of text as code points. */
const revealingText = (opts: HTMLReactParserOptions): HTMLReactParserOptions => ({
  ...opts,
  replace: (node, index) => {
    if (!isText(node)) return opts.replace?.(node, index);
    const shown = revealDirectionControls(node.data);
    return shown === node.data ? opts.replace?.(node, index) : <>{shown}</>;
  },
});

/** Adapts parsed message HTML to the shared source view. */
export function CodeBlock({ children = [], opts, highlightRegex }: CodeBlockProps) {
  const codeElement = children.find(
    (child): child is Element => isTag(child) && child.name === 'code'
  );
  const language = getCodeBlockLanguage(codeElement?.attribs.class);
  const label = codeElement?.attribs['data-label'] || undefined;
  const source = textContent(codeElement ? codeElement.children : children).replace(/\n$/, '');
  const formatted = !codeElement && opts !== undefined && children.some((child) => isTag(child));
  const searchSource = highlightRegex ? revealDirectionControls(source) : '';
  const searchMatch = highlightRegex !== undefined && toGlobal(highlightRegex).test(searchSource);
  const customBody = formatted
    ? domToReact(children as DOMNode[], revealingText(opts))
    : searchMatch
      ? renderStyledText(searchSource, highlightRegex)
      : undefined;

  return (
    <CodeBlockView
      source={source}
      language={language}
      label={label}
      customBody={customBody}
      renderLayout={
        !formatted && language?.toLowerCase() === 'mermaid'
          ? (layout) => <MermaidBlock {...layout} source={source} searchMatch={searchMatch} />
          : undefined
      }
    />
  );
}

/** Styles native `<details>` so the summary and body align, without scrolling on open. */
function RevealDetails({ children, className, ...props }: ComponentPropsWithoutRef<'details'>) {
  const nodes = React.Children.toArray(children);
  const summaryEnd =
    nodes.findIndex((child) => React.isValidElement(child) && child.type === 'summary') + 1;
  const body = nodes.slice(summaryEnd);
  return (
    <details {...props} className={classNames(disclosureCss.Disclosure, className)}>
      {nodes.slice(0, summaryEnd)}
      {body.length > 0 && <div className={disclosureCss.Body}>{body}</div>}
    </details>
  );
}

/**
 * A Matrix spoiler (`data-mx-spoiler`, whose value is an optional reason): hidden until clicked
 * or activated with the keyboard. Links inside never load a site icon, even once revealed.
 */
function Spoiler({ reason, children }: { reason?: string; children: ReactNode }) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  // While hidden, the first click or key press only reveals: a link inside is not followed
  // and the message around it does not see the click.
  const reveal = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setRevealed(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (revealed || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.click();
  };
  return (
    <span
      data-mx-spoiler={reason ?? ''}
      className={css.Spoiler({ active: revealed })}
      role={revealed ? undefined : 'button'}
      data-message-disclosure-toggle={revealed ? undefined : ''}
      tabIndex={revealed ? undefined : 0}
      aria-pressed={!revealed}
      aria-label={revealed ? undefined : reason || t('sharedUi.imageContent.spoiler')}
      title={revealed ? undefined : reason || undefined}
      onClick={revealed ? undefined : reveal}
      onKeyDown={onKeyDown}
    >
      <LinkFaviconContext value={false}>{children}</LinkFaviconContext>
    </span>
  );
}

const HEADING_SIZES = {
  h1: 'H3',
  h2: 'H4',
  h3: 'H5',
  h4: 'H6',
  h5: 'H6',
  h6: 'H6',
} as const;

const isHeading = (name: string): name is keyof typeof HEADING_SIZES =>
  Object.prototype.hasOwnProperty.call(HEADING_SIZES, name);

/**
 * Removes bidirectional controls from the text inside a link, in the parsed tree, so a link's
 * text cannot show an address in an order other than the one it holds.
 */
const stripLinkTextBidi = (nodes: ChildNode[]): void => {
  nodes.forEach((node) => {
    if (isText(node)) node.data = stripBidiControls(node.data);
    else if (isTag(node)) stripLinkTextBidi(node.children);
  });
};

const hasAncestor = (node: ChildNode, names: string[]): boolean => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isTag(parent) && names.includes(parent.name)) return true;
  }
  return false;
};

const hasClass = (classAttr: string | undefined, name: string): boolean =>
  !!classAttr && classAttr.split(/\s+/).includes(name);

const isFootnoteListItem = (attribs: Record<string, string>): boolean =>
  isFootnoteId(attribs.id) || hasClass(attribs.class, 'footnote-item');

const isTaskList = (children: ChildNode[]): boolean => {
  const items = children.filter((child): child is Element => isTag(child) && child.name === 'li');
  return (
    items.length > 0 &&
    items.every((item) => !isFootnoteListItem(item.attribs) && hasTaskListMarker(item.children))
  );
};

const withoutAttribute = (attribs: Record<string, string>, name: string) => {
  const rest = { ...attribs };
  delete rest[name];
  return rest;
};

type ReactCustomHtmlParserParams = {
  linkifyOpts: LinkifyOpts;
  matrixReferences?: MatrixReferenceContext;
  /** Search matches to mark in the text. */
  highlightRegex?: RegExp;
  /** Called for clicks on mentions; it receives the `data-mention-*` attributes. */
  handleMentionClick?: MouseEventHandler<HTMLElement>;
  /** Whether media is fetched with authentication (MSC3916). */
  useAuthentication?: boolean;
  /** Whether links show the icon of their site. */
  showLinkFavicons?: boolean;
  /**
   * Whether an image with an `https:` source shows as it is, for HTML whose sanitizer already
   * decided which such images load (a plugin's `imageSource`); otherwise only `mxc:` images show.
   */
  httpsImages?: boolean;
  /**
   * False for HTML that did not come from Matrix (a plugin's text from elsewhere): an `mxc:` image
   * then shows as its alt text, so the text's author cannot make the viewer's homeserver fetch
   * media. Unless false, `mxc:` images show, as in a message.
   */
  mxcImages?: boolean;
  /** False renders Matrix permalinks as checked links with authored content, not mention pills. */
  matrixMentions?: boolean;
  /** Do not open a confirmation dialog for an authored link. */
  passive?: boolean;
  /** A glance surface cannot mount focusable elements, disclosures or lazy rich embeds. */
  noninteractive?: boolean;
};

/** A `<span>` or `<div>` with `data-mx-maths`, which the MindRoom renderers typeset with KaTeX. */
const isMatrixMath = (name: string, attribs: Record<string, string>): boolean =>
  (name === 'span' || name === 'div') && typeof attribs['data-mx-maths'] === 'string';

const hasMatrixMathAncestor = (node: ChildNode): boolean => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isTag(parent) && isMatrixMath(parent.name, parent.attribs)) return true;
  }
  return false;
};

/** The MindRoom rendering of an element, if it has one; Matrix math typesets once KaTeX loads. */
const renderCustomElement = (
  name: string,
  attribs: Record<string, string>,
  children: ChildNode[],
  options: HTMLReactParserOptions,
  domNode?: ChildNode
): ReactElement | undefined =>
  isMatrixMath(name, attribs) ? (
    <WithKatex
      render={() => renderCustomHtmlElement(name, attribs, children, options, domNode) ?? null}
    />
  ) : (
    renderCustomHtmlElement(name, attribs, children, options, domNode)
  );

const skipHtmlSpace = (node: ChildNode | null, step: 'prev' | 'next'): ChildNode | null => {
  while (node && isText(node) && /^[\t\n\f\r ]*$/.test(node.data)) node = node[step];
  return node;
};

/** Mark a run of bare breaks at its first break, but leave inline hard breaks alone. */
const isInterParagraphBreak = (node: Element, marked: WeakSet<ChildNode>): boolean => {
  if (node.parent && isTag(node.parent)) return false;
  const prev = skipHtmlSpace(node.prev, 'prev');
  if (prev && isTag(prev) && prev.name === 'p') {
    const breaks = [node];
    let next = skipHtmlSpace(node.next, 'next');
    while (next && isTag(next) && next.name === 'br') {
      breaks.push(next);
      next = skipHtmlSpace(next.next, 'next');
    }
    if (next && isTag(next) && next.name === 'p') breaks.forEach((br) => marked.add(br));
  }
  return marked.has(node);
};

/** Parser options that render message HTML in a room (`roomId`, for member names). */
export const getReactCustomHtmlParser = (
  mx: MatrixClient,
  roomId: string | undefined,
  params: ReactCustomHtmlParserParams
): HTMLReactParserOptions => {
  const interParagraphBreaks = new WeakSet<ChildNode>();
  const matrixReferences =
    params.matrixMentions !== false && !params.noninteractive && !params.passive
      ? params.matrixReferences
      : undefined;
  const baseOptions: HTMLReactParserOptions = {
    replace(
      this: (HTMLReactParserOptions & { childrenOptions?: HTMLReactParserOptions }) | undefined,
      domNode
    ) {
      // Per-message parser options also apply to children of custom elements.
      const parserOptions = this?.childrenOptions ?? baseOptions;
      if (isText(domNode)) {
        // Whitespace keeps html-react-parser's handling, which drops it inside table structure.
        if (domNode.data.trim() === '' || hasAncestor(domNode, ['code', 'pre'])) return undefined;
        const linked = hasAncestor(domNode, ['a']);
        return (
          <>
            {renderTextWithLatex(domNode.data, {
              linkify: !linked,
              matrixReferences:
                !linked && !hasMatrixMathAncestor(domNode) ? matrixReferences : undefined,
              linkifyOpts: params.linkifyOpts,
              highlightRegex: params.highlightRegex,
              noninteractive: params.noninteractive,
            })}
          </>
        );
      }
      if (!isTag(domNode)) return undefined;

      const { name, attribs } = domNode;
      const children = domNode.children;
      if (params.noninteractive) {
        // Keep hidden content out of the tree, including out of a slider's value description.
        if (customHtmlSanitizerPolicy.allowedTags.includes(name)) return <></>;
        if (name === 'details') {
          const shown =
            'open' in attribs
              ? children
              : children.filter((child) => isTag(child) && child.name === 'summary').slice(0, 1);
          return <div>{domToReact(shown as DOMNode[], parserOptions)}</div>;
        }
        if (name === 'summary')
          return <strong>{domToReact(children as DOMNode[], parserOptions)}</strong>;
      }

      if (name === 'span' && 'data-mx-spoiler' in attribs) {
        if (params.noninteractive) return <span>{attribs['data-mx-spoiler'] || '•••'}</span>;
        const inner = withoutAttribute(attribs, 'data-mx-spoiler');
        return (
          <Spoiler reason={attribs['data-mx-spoiler'] || undefined}>
            {renderCustomElement(name, inner, children, parserOptions, domNode) ??
              domToReact(children as DOMNode[], parserOptions)}
          </Spoiler>
        );
      }

      const pasteMarker = params.noninteractive && getPasteMarkerFromNode(domNode);
      if (pasteMarker) return <PasteMarkerBadge marker={pasteMarker} />;

      const customElement =
        !params.noninteractive &&
        renderCustomElement(name, attribs, children, parserOptions, domNode);
      if (customElement) return customElement;

      const props = attributesToProps(attribs);
      if (isHeading(name)) {
        return (
          <Text
            {...props}
            as={name}
            size={HEADING_SIZES[name]}
            className={classNames(css.Heading, css.MarginSpaced, props.className)}
          >
            {domToReact(children as DOMNode[], parserOptions)}
          </Text>
        );
      }

      switch (name) {
        // Interactive tables were handled by the custom renderer above.
        case 'table':
          return (
            <table {...props} className={classNames(css.Table, props.className)}>
              {domToReact(children as DOMNode[], parserOptions)}
            </table>
          );
        case 'br':
          return isInterParagraphBreak(domNode, interParagraphBreaks) ? (
            <br {...props} data-inter-paragraph-break="" />
          ) : undefined;
        case 'p':
          return (
            <p {...props} className={classNames(css.Paragraph, css.MarginSpaced, props.className)}>
              {domToReact(children as DOMNode[], parserOptions)}
            </p>
          );
        case 'blockquote': {
          const callout = hasAncestor(domNode, ['blockquote', 'li'])
            ? undefined
            : extractCallout(children);
          if (callout) {
            const calloutProps = attributesToProps(withoutAttribute(attribs, 'cite'));
            const { highlightRegex } = params;
            return (
              <Callout
                {...calloutProps}
                type={callout.type}
                className={classNames(css.MarginSpaced, calloutProps.className)}
                renderTitle={
                  highlightRegex
                    ? (title) => {
                        if (hasNonEmptyMatch(title, highlightRegex)) {
                          return renderStyledText(title, highlightRegex);
                        }
                        if (
                          hasNonEmptyMatch(`[!${callout.type}]`, highlightRegex) ||
                          hasNonEmptyMatch(`[!${callout.type.toUpperCase()}]`, highlightRegex)
                        ) {
                          return <span className={css.highlightText}>{title}</span>;
                        }
                        return title;
                      }
                    : undefined
                }
              >
                {callout.bodyNodes.length > 0
                  ? domToReact(callout.bodyNodes as DOMNode[], parserOptions)
                  : undefined}
              </Callout>
            );
          }
          return (
            <blockquote
              {...props}
              className={classNames(css.BlockQuote, css.MarginSpaced, props.className)}
            >
              {domToReact(children as DOMNode[], parserOptions)}
            </blockquote>
          );
        }
        case 'ul': {
          const taskList = !params.noninteractive && isTaskList(children);
          return (
            <ul
              {...props}
              {...(taskList ? { role: 'list' } : undefined)}
              className={classNames(css.List, taskList && taskListCss.TaskList, props.className)}
            >
              {domToReact(children as DOMNode[], parserOptions)}
            </ul>
          );
        }
        case 'ol':
          return (
            <ol {...props} className={classNames(css.List, props.className)}>
              {domToReact(children as DOMNode[], parserOptions)}
            </ol>
          );
        case 'li': {
          const footnoteId = isFootnoteId(attribs.id) ? attribs.id : undefined;
          if (footnoteId || hasClass(attribs.class, 'footnote-item')) {
            if (params.noninteractive)
              return <li>{domToReact(children as DOMNode[], parserOptions)}</li>;
            const { id: _rawId, ...restProps } = props;
            return (
              <FootnoteItem
                {...restProps}
                footnoteId={footnoteId}
                className={classNames(footnoteCss.FootnoteItem, restProps.className)}
              >
                {domToReact(children as DOMNode[], parserOptions)}
              </FootnoteItem>
            );
          }
          if (params.noninteractive) return undefined;
          if (domNode.parent && isTag(domNode.parent) && domNode.parent.name === 'ul') {
            const task = extractTaskListItem(children);
            if (task) {
              const highlightMarker =
                params.highlightRegex !== undefined &&
                hasNonEmptyMatch(task.marker, params.highlightRegex);
              return (
                <TaskListItem {...props} checked={task.checked} highlightMarker={highlightMarker}>
                  {domToReact(task.bodyNodes as DOMNode[], parserOptions)}
                </TaskListItem>
              );
            }
          }
          return undefined;
        }
        case 'sup':
          if (hasClass(attribs.class, 'footnote-ref')) {
            return (
              <sup {...props} className={classNames(footnoteCss.FootnoteRef, props.className)}>
                {domToReact(children as DOMNode[], parserOptions)}
              </sup>
            );
          }
          return undefined;
        case 'hr':
          if (hasClass(attribs.class, 'footnotes-sep')) {
            return (
              <hr {...props} className={classNames(footnoteCss.FootnotesSep, props.className)} />
            );
          }
          return undefined;
        case 'section':
          if (hasClass(attribs.class, 'footnotes')) {
            return (
              <section {...props} className={classNames(footnoteCss.Footnotes, props.className)}>
                {domToReact(children as DOMNode[], parserOptions)}
              </section>
            );
          }
          return undefined;
        case 'pre':
          if (params.noninteractive) {
            return (
              <pre className={classNames(css.CodeBlock, css.MarginSpaced)}>
                {domToReact(children as DOMNode[], revealingText(parserOptions))}
              </pre>
            );
          }
          return (
            <CodeBlock opts={parserOptions} highlightRegex={params.highlightRegex}>
              {children}
            </CodeBlock>
          );
        case 'code':
          if (params.noninteractive) {
            return (
              <code className={hasAncestor(domNode, ['pre']) ? css.CodeBlockInternal : css.Code}>
                {domToReact(children as DOMNode[], revealingText(parserOptions))}
              </code>
            );
          }
          return (
            <code {...props} className={classNames(css.Code, props.className)}>
              {renderStyledText(
                revealDirectionControls(textContent(children)),
                params.highlightRegex
              )}
            </code>
          );
        case 'a': {
          const { href } = attribs;
          if (!href?.trim()) {
            // Keep the DOM `<a>` ancestor so Linkify skips child text, without rendering an anchor.
            return <span>{domToReact(children as DOMNode[], parserOptions)}</span>;
          }
          stripLinkTextBidi(children);
          if (params.noninteractive) {
            return linkTextMisleads(textContent(children, true), href) &&
              !containsSpoiler(children) ? (
              <bdi dir="ltr">{displayAddress(href)}</bdi>
            ) : (
              <span>{domToReact(children as DOMNode[], parserOptions)}</span>
            );
          }
          if (isFootnoteHref(href)) {
            const isBackref = hasClass(attribs.class, 'footnote-backref');
            const { id: _rawId, target: _target, rel: _rel, ...restProps } = props;
            // Keep plain backref text (U+21A9 U+FE0E) intact so emoji scaling does not split U+FE0E.
            const linkContent =
              isBackref && children.every(isText)
                ? textContent(children)
                : domToReact(children as DOMNode[], parserOptions);
            return (
              <FootnoteLink
                {...restProps}
                href={href}
                footnoteId={isFootnoteId(attribs.id) ? attribs.id : undefined}
                backref={isBackref}
                className={classNames(
                  isBackref ? footnoteCss.FootnoteBackref : footnoteCss.FootnoteRefLink,
                  restProps.className
                )}
              >
                {linkContent}
              </FootnoteLink>
            );
          }
          const content = domToReact(children as DOMNode[], parserOptions);
          const hasSpoiler = containsSpoiler(children);
          if (params.matrixMentions !== false && testMatrixTo(href)) {
            const trimmedText = textContent(children).trim();
            // A link whose text is its own URL has nothing to say beyond where it leads,
            // unless a spoiler hides it.
            const ownText = trimmedText !== href || hasSpoiler;
            const keepRoomLabel =
              ownText &&
              ('data-md' in attribs ||
                hasSpoiler ||
                (!href.startsWith('https://matrix.to/') &&
                  (!children.every(isText) || !/^[#!]/.test(trimmedText))));
            const mention = renderMatrixMention(
              mx,
              roomId,
              href,
              makeMentionCustomProps(params.handleMentionClick),
              ownText ? content : undefined,
              keepRoomLabel
            );
            if (mention) return mention;
          }
          if (params.passive && linkTextMisleads(textContent(children, true), href)) {
            if (hasSpoiler) return <span>{content}</span>;
            return <bdi dir="ltr">{displayAddress(href)}</bdi>;
          }
          const { id: _rawId, ...linkProps } = props;
          return (
            <CheckedMessageLink
              {...linkProps}
              passive={params.passive}
              showFavicon={!!params.showLinkFavicons && !hasSpoiler}
            >
              {content}
            </CheckedMessageLink>
          );
        }
        case 'img': {
          const { src, alt, title } = attribs;
          // Matrix message HTML may only show images from the homeserver (mxc: URIs).
          if (!src?.startsWith('mxc://')) {
            return params.httpsImages && src?.startsWith('https://') ? undefined : <>{alt ?? ''}</>;
          }
          if (params.mxcImages === false) return <>{alt ?? ''}</>;
          const url = mxcUrlToHttp(mx, src, params.useAuthentication) ?? src;
          if ('data-mx-emoticon' in attribs) {
            return (
              <span className={css.EmoticonBase}>
                <InlineImage
                  client={mx}
                  mxcUri={src}
                  src={url}
                  alt={alt ?? title ?? ''}
                  title={title ?? alt}
                  kind="emoticon"
                />
              </span>
            );
          }
          return (
            <InlineImage
              {...props}
              client={mx}
              mxcUri={src}
              src={url}
              alt={alt ?? ''}
              kind={hasAncestor(domNode, ['a']) ? 'linked' : 'standalone'}
            />
          );
        }
        default:
          return undefined;
      }
    },
    // Wrap <details> in transform rather than replace so outer option wrappers (such as tool-trace
    // marker parsing in HtmlBlocks.tsx) still process children inside <details>.
    transform: (reactNode, domNode) => {
      if (
        isTag(domNode) &&
        domNode.name === 'details' &&
        React.isValidElement<ComponentPropsWithoutRef<'details'>>(reactNode) &&
        reactNode.type === 'details'
      ) {
        return <RevealDetails key={reactNode.key} {...reactNode.props} />;
      }
      return reactNode as JSX.Element | string | null;
    },
  };
  return baseOptions;
};

export const getPassiveMessageHtmlParser = (
  mx: MatrixClient,
  roomId: string | undefined,
  noninteractive = false
) =>
  getReactCustomHtmlParser(mx, roomId, {
    linkifyOpts: LINKIFY_OPTS,
    matrixMentions: false,
    mxcImages: false,
    passive: true,
    noninteractive,
  });
