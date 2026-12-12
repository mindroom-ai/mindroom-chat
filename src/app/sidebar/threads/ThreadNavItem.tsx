import classNames from 'classnames';
import { memo, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { Box, Icon, IconButton, Icons, Text, Tooltip } from 'folds';
import { TooltipProvider, ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { NavButton, NavItem, NavItemContent } from '../../ui/nav/NavItem';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSyncEngine } from '../../event-store/engine/engineContext';
import { loadCachedThreadRootsByIds } from '../../event-store/cache/eventRepository';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import { decryptLoadedEvent } from '../../event-store/cache/useRoomEvent';
import { getSerializedReplacementEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
import { createIsKnownRedacted } from '../../matrix/eventRevision';
import { resolveMessageEdits } from '../../matrix/room';
import {
  resolveThreadPreview,
  type ThreadPreview,
} from '../../event-store/threads/threadMessagePreview';
import { requestCachedThreadRoot, saveThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { usePinnedEventIds as useRoomPinnedEvents } from '../../event-store/threads/useThreadPinning';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { buildCompactThreadCardViewModelFromRecord } from '../../threads/overview/compactThreadCardViewModel';
import { useInitializeShownThread } from '../../threads/useInitializeShownThread';
import { TriggersIcon } from '../../triggers/TriggersIcon';
import { ThreadStreamingDot } from '../../threads/ThreadStreamingDot';
import { ThreadLiveStatusRows } from '../../threads/ThreadLiveStatusRows';
import { ThreadNavPluginDetails } from './ThreadNavPluginDetails';
import { useRoomViewMode } from '../../navigation/useRoomViewMode';
import { useToggleThreadResolution } from '../../threads/tags/useRoomThreadTags';
import * as css from './threadNav.css';
import './threadNavReveal.css';
import { rowControlsShift } from '../../ui/nav/NavItem.css';

type ThreadNavItemProps = {
  entry: CrossRoomThreadIndexEntry;
  /** Pinned to the top of this user's sidebar list (not a room pin). */
  pinned: boolean;
  onTogglePin: () => void;
  selected: boolean;
  /** Hint-only rows may display a saved root but must not give it to the SDK. */
  rootFallback?: 'adopt' | 'display' | 'none';
};

/**
 * What a row of one thread shows and does, in the sidebar and on Home: its room, its card's model,
 * its age, and opening it, as the room's view mode opens a thread.
 */
export const useThreadEntryRow = (entry: CrossRoomThreadIndexEntry, showCachedRoot = false) => {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const room = mx.getRoom(entry.roomId);
  const { navigateRoom, navigateRoomThreadDirect } = useRoomNavigate();
  const { viewMode } = useRoomViewMode(entry.roomId);
  const relativeTime = useRelativeTime(entry.lastActivityTs);
  const shownRef = useInitializeShownThread(entry.roomId, entry.threadRootId);
  const { threadRootId, threadRecord } = entry;
  const rootEvent = room?.getThread(threadRootId)?.rootEvent ?? room?.findEventById(threadRootId);
  const engine = useSyncEngine();
  const { sessionId } = engine;
  const userId = mx.getUserId();
  const wantCachedRoot = showCachedRoot && entry.cachedOwnRoot === true && !rootEvent;
  const request = useMemo(
    () =>
      wantCachedRoot && room && userId ? { mx, room, sessionId, threadRootId, userId } : undefined,
    [mx, wantCachedRoot, room, sessionId, threadRootId, userId]
  );
  const [cached, setCached] = useState<{ request: typeof request; preview: ThreadPreview }>();
  useEffect(() => {
    if (!request) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void loadCachedThreadRootsByIds(request.sessionId, request.room.roomId, [request.threadRootId])
      .then(async ([saved]) => {
        if (signal.aborted || saved?.rootEvent.sender !== request.userId) return;
        // The SDK mapper may reuse a live event. Keep this copy private to the row.
        const root = new MatrixEvent({ ...saved.rootEvent, room_id: request.room.roomId });
        const edit = getSerializedReplacementEvent(root);
        const isRedacted = createIsKnownRedacted(request.room, new Set());
        const edits = isSameSenderEditEvent(root, edit) && !isRedacted(edit) ? [edit] : [];
        const copies = [root, ...edits].filter((event) => event.isEncrypted());
        const decryptions = copies.map((event) => decryptLoadedEvent(request.mx, event));
        if (copies.length) releaseDetachedDecryptionsOnAbort(request.mx, copies, signal);
        await Promise.all(decryptions);
        if (signal.aborted || isRedacted(root)) return;
        const content = resolveMessageEdits(
          root,
          edits.filter((event) => !isRedacted(event))
        ).content;
        setCached({ request, preview: resolveThreadPreview(content) });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [request]);
  const preview = cached && cached.request === request ? cached.preview : undefined;
  const viewModel = useMemo(() => {
    if (!room) return undefined;
    const { presentation } = threadRecord;
    const record =
      preview && userId
        ? {
            ...threadRecord,
            presentation: {
              ...presentation,
              rootPreviewText: preview.text,
              rootPreviewLocalization: preview.localization,
              participantIds: [...new Set([...presentation.participantIds, userId])],
            },
          }
        : threadRecord;
    return buildCompactThreadCardViewModelFromRecord({
      record,
      room,
      currentUserId: userId ?? undefined,
      mx,
      useAuthentication,
      t,
      locale: i18n.language,
    });
  }, [preview, threadRecord, i18n.language, mx, room, t, useAuthentication, userId]);
  const open = () => {
    if (viewMode === 'classic') navigateRoom(entry.roomId, entry.threadRootId);
    else navigateRoomThreadDirect(entry.roomId, entry.threadRootId);
  };
  return { engine, room, rootEvent, viewModel, relativeTime, shownRef, open };
};

/**
 * One thread in the sidebar's THREADS list: its title, an unread dot, and on hover the room,
 * agents, size and age of the thread, what runs in it now and plugins' details, with actions to
 * pin it in the sidebar and resolve it.
 */
export const ThreadNavItem = memo(
  ({ entry, pinned, onTogglePin, selected, rootFallback = 'adopt' }: ThreadNavItemProps) => {
    const { t } = useTranslation();
    const mx = useMatrixClient();
    const { engine, room, rootEvent, viewModel, relativeTime, shownRef, open } = useThreadEntryRow(
      entry,
      rootFallback === 'display'
    );
    const [pinHovered, setPinHovered] = useState(false);

    // The row's title is its root's text. A root the SDK has is saved for offline starts; a thread
    // known only from its replies (an offline start) takes its root from the event cache.
    useEffect(() => {
      if (!room) return;
      if (rootEvent) saveThreadRoot(engine.persist, room, entry.threadRootId, rootEvent);
      else if (rootFallback === 'adopt')
        requestCachedThreadRoot(mx, engine.sessionId, room, entry.threadRootId);
    }, [engine, entry.threadRootId, mx, room, rootEvent, rootFallback]);

    if (!room) return null;
    return (
      <ThreadNavItemRow
        entry={entry}
        room={room}
        title={viewModel?.displayTitleText ?? entry.summaryText}
        streaming={viewModel?.isStreaming === true}
        triggerLabel={viewModel?.triggerLabel}
        agentNames={
          viewModel?.participants
            .filter((participant) => participant.userId !== mx.getUserId())
            .map((participant) => participant.displayName) ?? []
        }
        messageCountLabel={viewModel?.messageCountLabel}
        activityTitle={viewModel?.lastActivityTitle}
        relativeTime={relativeTime}
        shownRef={shownRef}
        pinned={pinned}
        pinHovered={pinHovered}
        setPinHovered={setPinHovered}
        onTogglePin={onTogglePin}
        selected={selected}
        onOpen={open}
        t={t}
      />
    );
  }
);

ThreadNavItem.displayName = 'ThreadNavItem';

const rowWeightStyle = { fontWeight: 'inherit' } as const;

type RowProps = {
  entry: CrossRoomThreadIndexEntry;
  room: Room;
  title: string;
  /** An agent streams a reply in the thread, which its Compact card shows too. */
  streaming: boolean;
  triggerLabel?: string;
  agentNames: string[];
  messageCountLabel?: string;
  activityTitle?: string;
  relativeTime?: string;
  shownRef: ReturnType<typeof useInitializeShownThread>;
  pinned: boolean;
  pinHovered: boolean;
  setPinHovered: (hovered: boolean) => void;
  onTogglePin: () => void;
  selected: boolean;
  onOpen: () => void;
  t: TFunction;
};

function ThreadNavItemRow({
  entry,
  room,
  title,
  streaming,
  triggerLabel,
  agentNames,
  messageCountLabel,
  activityTitle,
  relativeTime,
  shownRef,
  pinned,
  pinHovered,
  setPinHovered,
  onTogglePin,
  selected,
  onOpen,
  t,
}: RowProps) {
  const roomPinnedIds = useRoomPinnedEvents(room);
  const { canToggle, setResolved, updating } = useToggleThreadResolution(room);
  // A thread pinned in the room is kept there on purpose, so the sidebar offers no Resolve for it.
  const roomPinned = roomPinnedIds.includes(entry.threadRootId);
  const pinLabel = pinned ? t('threadNav.unpin') : t('threadNav.pin');

  const details = (
    <Box direction="Column" gap="200">
      <Text size="T300">{title}</Text>
      <div className={css.EntryTooltipDetails}>
        <Text as="span" size="T200" priority="300">
          {t('threadNav.room')}
        </Text>
        <Text as="span" size="T200">
          {revealDirectionControls(entry.roomName)}
        </Text>
        {agentNames.length > 0 && (
          <>
            <Text as="span" size="T200" priority="300">
              {t('threadNav.agents')}
            </Text>
            <Text as="span" size="T200">
              {agentNames.join(', ')}
            </Text>
          </>
        )}
        {messageCountLabel && (
          <>
            <Text as="span" size="T200" priority="300">
              {t('threadNav.messages')}
            </Text>
            <Text as="span" size="T200">
              {messageCountLabel}
            </Text>
          </>
        )}
        {relativeTime && (
          <>
            <Text as="span" size="T200" priority="300">
              {t('threadNav.lastActivity')}
            </Text>
            <Text as="span" size="T200" title={activityTitle}>
              {relativeTime}
            </Text>
          </>
        )}
        {/* The tooltip mounts its content only while open, so the rows follow their stores then. */}
        <ThreadLiveStatusRows room={room} entry={entry} />
      </div>
      <ThreadNavPluginDetails room={room} threadId={entry.threadRootId} />
    </Box>
  );

  return (
    <TooltipProvider
      position="Right"
      align="Start"
      offset={8}
      delay={0}
      tooltip={<Tooltip className={css.EntryTooltip}>{details}</Tooltip>}
    >
      {(triggerRef) => (
        <NavItem
          ref={triggerRef}
          className={css.Entry}
          variant="Background"
          radii="400"
          highlight={entry.isUnread}
          aria-selected={selected}
        >
          <NavButton
            type="button"
            onClick={onOpen}
            aria-label={[
              t('thread.aria.openThread', { title }),
              streaming && t('thread.aria.agentStreaming'),
              triggerLabel,
              revealDirectionControls(entry.roomName),
              relativeTime && `${t('threadNav.lastActivity')} ${relativeTime}`,
            ]
              .filter(Boolean)
              .join('. ')}
          >
            <NavItemContent as="span">
              <Box as="span" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
                <Text
                  as="span"
                  size="T300"
                  priority={entry.isUnread ? '500' : '300'}
                  truncate
                  {...ownDirectionLine}
                  className={css.EntrySummary}
                  // The text size sets its own weight; the title takes the row's instead (medium, bold
                  // when unread), like a room's name.
                  style={rowWeightStyle}
                  ref={shownRef}
                >
                  {title}
                </Text>
                {streaming && <ThreadStreamingDot aria-hidden="true" />}
                {triggerLabel && (
                  <span title={triggerLabel} aria-hidden="true" data-thread-triggers="true">
                    <Icon size="50" src={TriggersIcon} />
                  </span>
                )}
                {entry.isUnread && <span className={css.EntryUnreadDot} aria-hidden="true" />}
              </Box>
            </NavItemContent>
          </NavButton>
          <Box
            as="span"
            alignItems="Center"
            gap="100"
            className={classNames(css.EntryActions, rowControlsShift)}
          >
            <IconButton
              size="300"
              radii="300"
              variant="Background"
              className={pinned ? css.EntryPinButtonPinned : undefined}
              aria-label={pinLabel}
              aria-pressed={pinned}
              onMouseEnter={() => setPinHovered(true)}
              onMouseLeave={() => setPinHovered(false)}
              onClick={onTogglePin}
            >
              <Icon size="100" src={Icons.Pin} filled={pinned || pinHovered} />
            </IconButton>
            {canToggle && !roomPinned && !entry.isResolved && (
              <IconButton
                size="300"
                radii="300"
                variant="Background"
                aria-label={t('thread.resolve')}
                disabled={updating}
                onClick={() => void setResolved(entry.threadRootId, true)}
              >
                <Icon size="100" src={Icons.CheckTwice} />
              </IconButton>
            )}
          </Box>
        </NavItem>
      )}
    </TooltipProvider>
  );
}
