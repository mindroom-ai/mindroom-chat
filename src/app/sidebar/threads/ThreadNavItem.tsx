import { IconButton } from '../../ui/glass/GlassPrimitives';
import classNames from 'classnames';
import { IconActivity, IconMessageCircle } from '@tabler/icons-react';
import { memo, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { MatrixEvent, RoomStateEvent, type Room } from 'matrix-js-sdk';
import type { NavigateOptions } from 'react-router-dom';
import { Box, Icon, Icons, Text, Tooltip } from 'folds';
import { TooltipProvider, ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { NavButton, NavItem, NavItemContent } from '../../ui/nav/NavItem';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSyncEngine } from '../../event-store/engine/engineContext';
import {
  decryptDetachedEvents,
  loadCachedThreadRootsByIds,
} from '../../event-store/cache/eventRepository';
import { getSerializedReplacementEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
import { createIsKnownRedacted } from '../../matrix/eventRevision';
import { resolveMessageEdits } from '../../matrix/room';
import {
  resolveThreadPreview,
  type ThreadPreview,
} from '../../event-store/threads/threadMessagePreview';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { requestCachedThreadRoot, saveThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { preserveHomeRoomsScrollState } from '../../routes/roomNavigateState';
import { usePinnedEventIds as useRoomPinnedEvents } from '../../event-store/threads/useThreadPinning';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import type { LiveThreadWorkflowRow } from '../../threads/page/liveThreadWorkflow';
import { buildCompactThreadCardViewModelFromRecord } from '../../threads/overview/compactThreadCardViewModel';
import { useInitializeShownThread } from '../../threads/useInitializeShownThread';
import { THREAD_WAITING_CUES } from '../../threads/threadWaitingCue';
import { TriggersIcon } from '../../triggers/TriggersIcon';
import { ThreadStreamingDot } from '../../threads/ThreadStreamingDot';
import { ThreadLiveStatusRows } from '../../threads/ThreadLiveStatusRows';
import { ThreadNavPluginDetails } from './ThreadNavPluginDetails';
import { useRoomViewMode } from '../../navigation/useRoomViewMode';
import { useToggleThreadIgnore } from '../../threads/ignore/useThreadIgnoreActions';
import { useToggleThreadResolution } from '../../threads/tags/useRoomThreadTags';
import * as css from './threadNav.css';
import './threadNavReveal.css';
import { useThreadRowMenu, type ThreadRowMenuControl } from './ThreadRowMenu';
import { PairedTouchTarget } from '../../ui/styles/TouchTarget.css';
import { CompactTouchNavRows, rowControlsShift } from '../../ui/nav/NavItem.css';

type RowMenuProps = {
  menuExpanded: boolean;
  openMenu: ThreadRowMenuControl['open'];
};

type ThreadNavRowInput = RowMenuProps &
  Pick<LiveThreadWorkflowRow, 'entry' | 'section' | 'waitingKind'> & {
    focusDockHeading: () => void;
    selected: boolean;
  };

type ThreadNavItemProps = ThreadNavRowInput & {
  /** Hint-only rows may display a saved root but must not give it to the SDK. */
  rootFallback?: 'adopt' | 'display' | 'none';
};

/**
 * What a row of one thread shows and does, in the sidebar and on Home: its room, its card's model,
 * its age, and opening it, as the room's view mode opens a thread.
 */
export const useThreadEntryRow = (
  entry: CrossRoomThreadIndexEntry,
  showCachedRoot = false,
  options?: NavigateOptions
) => {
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
        await decryptDetachedEvents(request.mx, [root, ...edits], signal);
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
  // Titles and participants show member names, which the index entry does not hold.
  const [memberVersion, refreshMembers] = useForceUpdate();
  useEffect(() => {
    if (typeof room?.on !== 'function') return undefined;
    room.on(RoomStateEvent.Members, refreshMembers);
    return () => void room.removeListener(RoomStateEvent.Members, refreshMembers);
  }, [room, refreshMembers]);
  const viewModel = useMemo(() => {
    void memberVersion;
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
  }, [memberVersion, preview, threadRecord, i18n.language, mx, room, t, useAuthentication, userId]);
  const open = () => {
    if (viewMode === 'classic') navigateRoom(entry.roomId, entry.threadRootId, options);
    else navigateRoomThreadDirect(entry.roomId, entry.threadRootId, undefined, options);
  };
  return { engine, room, rootEvent, viewModel, relativeTime, shownRef, open };
};

/**
 * One thread in the Live threads dock, with hover details and quick Ignore and Resolve actions.
 */
export const ThreadNavItem = memo(({ rootFallback = 'adopt', ...props }: ThreadNavItemProps) => {
  const { entry } = props;
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { engine, room, rootEvent, viewModel, relativeTime, shownRef, open } = useThreadEntryRow(
    entry,
    rootFallback === 'display',
    { state: preserveHomeRoomsScrollState }
  );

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
      {...props}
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
      onOpen={open}
      t={t}
    />
  );
});

ThreadNavItem.displayName = 'ThreadNavItem';

type RowProps = ThreadNavRowInput & {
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
  onOpen: () => void;
  t: TFunction;
};

function ThreadNavItemRow({
  entry,
  section,
  waitingKind,
  room,
  title,
  streaming,
  triggerLabel,
  agentNames,
  messageCountLabel,
  activityTitle,
  relativeTime,
  shownRef,
  focusDockHeading,
  menuExpanded,
  openMenu,
  selected,
  onOpen,
  t,
}: RowProps) {
  const roomPinnedIds = useRoomPinnedEvents(room);
  const { canToggle, setResolved, updating } = useToggleThreadResolution(room);
  // A thread pinned in the room is kept there on purpose, so the sidebar offers no Resolve for it.
  const roomPinned = roomPinnedIds.includes(entry.threadRootId);
  const canResolve = canToggle && !roomPinned && !entry.isResolved;
  const confirmed = isConfirmedMatrixEventId(entry.threadRootId);
  const toggleIgnore = useToggleThreadIgnore(room, entry.threadRootId, entry.threadRecord);
  const working = section === 'working';
  const waitingCue = waitingKind ? THREAD_WAITING_CUES[waitingKind] : undefined;
  const StatusIcon = waitingCue?.Icon ?? (working ? IconActivity : IconMessageCircle);

  const { rowMenu, more } = useThreadRowMenu(
    () => ({
      room,
      rootId: entry.threadRootId,
      threadRecord: entry.threadRecord,
      summaryText: getThreadPrimarySummaryText(entry.threadRecord.presentation),
      onOpenThread: onOpen,
    }),
    { expanded: menuExpanded, open: openMenu },
    confirmed || canResolve
  );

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
          className={classNames(css.Entry, CompactTouchNavRows)}
          data-scroll-anchor={entry.key}
          variant="Background"
          radii="400"
          highlight={entry.isUnread}
          aria-selected={selected}
        >
          <NavButton
            {...rowMenu}
            type="button"
            onClick={onOpen}
            aria-label={[
              t('thread.aria.openThread', { title }),
              t(working ? 'thread.workflow.working' : 'thread.workflow.needsYou'),
              waitingCue && t(waitingCue.labelKey),
              streaming && t('thread.aria.agentStreaming'),
              triggerLabel,
              revealDirectionControls(entry.roomName),
              relativeTime && `${t('threadNav.lastActivity')} ${relativeTime}`,
            ]
              .filter(Boolean)
              .join('. ')}
          >
            <NavItemContent as="span" className={css.EntryContent}>
              <span className={css.EntryStatusSlot} aria-hidden>
                <StatusIcon
                  className={css.EntryStatus}
                  data-waiting={waitingKind}
                  data-working={(!waitingKind && working) || undefined}
                  size="1em"
                  stroke={1.8}
                />
                {streaming && <ThreadStreamingDot aria-hidden="true" />}
              </span>
              <Box as="span" alignItems="Center" gap="100" grow="Yes" style={{ minWidth: 0 }}>
                <Text
                  as="span"
                  size="T300"
                  priority={entry.isUnread || selected ? '500' : '300'}
                  truncate
                  {...ownDirectionLine}
                  className={css.EntrySummary}
                  ref={shownRef}
                >
                  {title}
                </Text>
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
            data-shown={menuExpanded || undefined}
          >
            {confirmed && (
              <IconButton
                type="button"
                size="300"
                radii="300"
                variant="Background"
                className={PairedTouchTarget}
                aria-label={t('threadActions.ignore')}
                onClick={({ currentTarget, detail }) =>
                  toggleIgnore((nextIgnored) => {
                    if (
                      nextIgnored &&
                      detail === 0 &&
                      currentTarget.ownerDocument.activeElement === currentTarget
                    ) {
                      focusDockHeading();
                    }
                  })
                }
              >
                <Icon size="100" src={Icons.EyeBlind} />
              </IconButton>
            )}
            {canResolve && (
              <IconButton
                size="300"
                radii="300"
                variant="Background"
                className={PairedTouchTarget}
                aria-label={t('thread.resolve')}
                disabled={updating}
                onClick={() => void setResolved(entry.threadRootId, true)}
              >
                <Icon size="100" src={Icons.CheckTwice} />
              </IconButton>
            )}
            {more}
          </Box>
        </NavItem>
      )}
    </TooltipProvider>
  );
}
