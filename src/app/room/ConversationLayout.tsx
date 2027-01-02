import {
  Activity,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { atom } from 'jotai';
import { LoadedThreadRowsContext, type LoadedThreadRows } from '../threads/loadedThreadRows';
import { useTranslation } from 'react-i18next';
import { ErrorBoundary } from 'react-error-boundary';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { Box, Text, color, config } from 'folds';
import { corner } from '../ui/styles/corners';
import { ThreadApprovalQueue } from '../approvals/ThreadApprovalControls';
import { ThreadApprovalProvider } from '../approvals/ThreadApprovalProvider';
import { BackgroundJobsBar } from '../background-jobs/BackgroundJobsBar';
import { reportBoundaryError } from '../bug-reports/error-reporting/errorReporting';
import { crampedReplyDraftCap } from '../editor/Editor.css';
import {
  isConfirmedMatrixEventId,
  isLocalEchoEventId,
} from '../event-store/threads/threadRouteUtils';
import {
  PaneCollapsedContext,
  PassivePeekContext,
  usePaneCollapsed,
  usePassivePeek,
} from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { FailedSendActions } from '../messages/FailedSendActions';
import { RoomViewFollowing } from '../timeline/RoomViewFollowing';
import { RoomViewTyping } from '../timeline/typing/RoomViewTyping';
import { SurfaceProvider } from '../ui/glass/SurfaceContext';
import { NoticeSlot } from '../ui/noticeSlots';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { ROOM_AREA_ATTRIBUTE, UPLOAD_FOOTER_HEIGHT } from '../ui/styles/threadHeaderInset';
import { RoomTombstone } from './RoomTombstone';
import * as css from './RoomView.css';

// The box is the positioning box of the floating header, dock and footer.
const AREA_STYLE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
};
// Collapsed (the room under its thread filling the page), it takes no room in its row.
const COLLAPSED_STYLE: CSSProperties = {
  ...AREA_STYLE,
  flex: '0 0 0',
  contentVisibility: 'hidden',
};
const TIMELINE_STYLE: CSSProperties = { minHeight: 0, minWidth: 0 };
// Groups what a plugin's cover hides, without a box of its own in the layout.
const CONVERSATION_STYLE: CSSProperties = { display: 'contents' };
// The typing strip, background jobs, who has read the latest message and approvals float just
// above the composer, under what rises from it (the footer, at the same z-index, comes later).
const DOCK_STYLE: CSSProperties = {
  position: 'absolute',
  insetInline: 0,
  bottom: 'var(--room-composer-height, 0px)',
  zIndex: 5,
  pointerEvents: 'none',
};
// The footer starts with an empty box where a selection can end. A triple click selects up to the
// start of the next paragraph; on the conversation's last text, with nothing in between, that
// start was in the composer, and Chrome moved the selection and the focus there as the held drag
// went back up. Without text, the box copies nothing.
const SELECTION_STOP_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  pointerEvents: 'none',
};
// Where the composer would be: why it is not there; or above it, what to do about the unsent root.
const NOTICE_STYLE: CSSProperties = {
  background: color.SurfaceVariant.Container,
  marginInline: overlay.composerGutter,
  marginBlockEnd: config.space.S400,
  color: color.SurfaceVariant.OnContainer,
  padding: `${config.space.S300} ${config.space.S400}`,
  borderRadius: corner.composer,
};

const setInset = (area: HTMLElement, property: string, height: number) => {
  const value = `${height}px`;
  if (area.style.getPropertyValue(property) !== value) area.style.setProperty(property, value);
};

const getUploadStack = (footer: HTMLElement | null) =>
  footer?.querySelector<HTMLElement>('[data-room-upload-stack]') ?? null;

const measureOverlayInsets = (
  area: HTMLElement,
  header: HTMLElement | null,
  footer: HTMLElement | null,
  dock: HTMLElement | null
) => {
  const headerHeight = header?.offsetHeight ?? 0;
  const composerHeight = footer?.offsetHeight ?? 0;
  const footerHeight = composerHeight + (dock?.offsetHeight ?? 0);
  setInset(area, '--room-header-height', headerHeight);
  setInset(area, '--room-composer-height', composerHeight);
  setInset(area, '--room-footer-height', footerHeight);
  return footerHeight;
};

const measureUploadInset = (
  area: HTMLElement,
  uploadStack: HTMLElement | null,
  footerHeight: number
) => {
  const stackHeight = uploadStack?.offsetHeight ?? 0;
  if (stackHeight > 0) setInset(area, UPLOAD_FOOTER_HEIGHT, footerHeight + stackHeight);
  else if (area.style.getPropertyValue(UPLOAD_FOOTER_HEIGHT)) {
    area.style.removeProperty(UPLOAD_FOOTER_HEIGHT);
  }
};

// Only move the draft's own scrollport, leaving the selection and page in place.
const revealClippedReplyCaret = (port: HTMLElement) => {
  const { activeElement } = port.ownerDocument;
  const selection = port.ownerDocument.getSelection();
  if (!port.contains(activeElement) || !selection?.isCollapsed) return;
  if (!activeElement?.contains(selection.anchorNode)) return;
  if (!getComputedStyle(port).getPropertyValue(crampedReplyDraftCap)) return;
  const caret = selection.getRangeAt(0).getBoundingClientRect();
  if (caret.height === 0) return;
  const top = port.getBoundingClientRect().top + port.clientTop;
  const bottom = top + port.clientHeight;
  if (caret.bottom > bottom) port.scrollTop += Math.ceil(caret.bottom - bottom);
  else if (caret.top < top) port.scrollTop -= Math.ceil(top - caret.top);
};

/**
 * Keeps the physical header, composer and footer heights and any upload clearance on the box.
 * The scroll areas and overlays use them to stay clear of the conversation chrome. Measure anew
 * when `parts` changes, as a header or composer can mount or unmount.
 */
const useOverlayInsets = (
  areaRef: RefObject<HTMLElement | null>,
  headerRef: RefObject<HTMLDivElement | null>,
  footerRef: RefObject<HTMLElement | null>,
  dockRef: RefObject<HTMLElement | null>,
  parts: string,
  suspendMeasurement: boolean
) => {
  const attachHeader = useCallback(
    (header: HTMLDivElement | null) => {
      headerRef.current = header;
      // On detach, leave the last inset for a warm collapsed timeline.
      if (!header?.parentElement) return;
      // The DOM is in place before the timeline restores, even though later refs are not.
      const conversation = header.nextElementSibling;
      const area = header.parentElement;
      const footer =
        conversation?.querySelector<HTMLElement>(':scope > [data-room-footer="true"]') ?? null;
      const footerHeight = measureOverlayInsets(
        area,
        header,
        footer,
        conversation?.querySelector<HTMLElement>(':scope > [data-room-dock="true"]') ?? null
      );
      measureUploadInset(area, getUploadStack(footer), footerHeight);
    },
    [headerRef]
  );

  useLayoutEffect(() => {
    // Leave the last insets on the area while its warm timeline is hidden.
    if (suspendMeasurement) return undefined;
    const area = areaRef.current;
    if (!area || typeof ResizeObserver === 'undefined') return undefined;
    const stack = getUploadStack(footerRef.current);
    const draft = footerRef.current?.querySelector<HTMLElement>(
      ':scope[data-footer-of="thread"] [data-composer-editor-scrollport]'
    );
    let draftHeight = draft?.clientHeight ?? 0;
    const measure = () =>
      measureOverlayInsets(area, headerRef.current, footerRef.current, dockRef.current);
    let footerHeight = measure();
    measureUploadInset(area, stack, footerHeight);
    let frame = 0;
    const observer = new ResizeObserver(() => {
      footerHeight = measure();
      const height = draft?.clientHeight ?? 0;
      if (draft && height > 0 && height < draftHeight) revealClippedReplyCaret(draft);
      draftHeight = height;
      // Publish before the next resize delivery so the shallower footer probe can pin the end.
      if (!stack || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureUploadInset(area, stack, footerHeight);
      });
    });
    // Match offsetHeight, including padding when only the safe-area inset changes.
    [headerRef, footerRef, dockRef].forEach((ref) => {
      if (ref.current) observer.observe(ref.current, { box: 'border-box' });
    });
    if (stack) observer.observe(stack, { box: 'border-box' });
    if (draft) observer.observe(draft);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [areaRef, dockRef, footerRef, headerRef, parts, suspendMeasurement]);

  return attachHeader;
};

/**
 * Where the composer would be, why it is not there: an upgraded room or no permission to post;
 * or above it, the Retry and Delete of a thread's root that did not send.
 */
export function ComposerNotice({
  room,
  failedRoot,
  stacked = false,
  tombstone,
  canMessage,
}: {
  room: Room;
  failedRoot?: MatrixEvent;
  stacked?: boolean;
  tombstone?: MatrixEvent;
  canMessage: boolean;
}) {
  const { t } = useTranslation();
  if (failedRoot) {
    const style = stacked
      ? { ...NOTICE_STYLE, marginInline: 0, marginBlockEnd: overlay.composerStackGap }
      : NOTICE_STYLE;
    return <FailedSendActions room={room} event={failedRoot} style={style} />;
  }
  if (tombstone) return <RoomTombstone tombstone={tombstone} style={NOTICE_STYLE} />;
  if (canMessage) return null;
  return (
    <Box justifyContent="Center" style={NOTICE_STYLE}>
      <Text size="T300" priority="300">
        {t('mindroomUi.threads.mindroomRoomView.youDoNotHavePermissionToPostInThisRoom')}
      </Text>
    </Box>
  );
}

export type ConversationLayoutProps = {
  room: Room;
  /** The thread it shows; none for the room's own messages. */
  threadId?: string;
  threadOverview?: boolean;
  /** The box: positions the header, dock and footer, measures their insets, takes `useInert`. */
  areaRef: RefObject<HTMLDivElement | null>;
  /** The floating header's contents, given the header's element (for the plugins' slot). */
  header?: (headerRef: RefObject<HTMLDivElement | null>) => ReactNode;
  timeline: ReactNode;
  focusConversation: () => void;
  canCancelJobs: boolean;
  /** A fork draft: the thread's approvals and jobs show without acting on the thread. */
  readOnly?: boolean;
  /** False when the conversation is mounted but does not own keyboard actions. */
  keyboardActive?: boolean;
  /** True while mounted passively during an uncommitted swipe preview. */
  passive?: boolean;
  /** Only the primary conversation hosts bottom notices. */
  bottomNotice?: boolean;
  notice?: ReactNode;
  composer?: ReactNode;
  /** Takes no room in its row and hides the conversation (the room under a filling thread). */
  collapsed?: boolean;
  /** Keep an already shown Compact overview mounted behind a filling thread. */
  keepAliveOnCollapse?: boolean;
  keepComposerMounted?: boolean;
  /** The element a plugin's cover hides: timeline, dock and footer. */
  conversationRef?: RefObject<HTMLDivElement | null>;
  /** Layers over the conversation, under the header: the plugin cover. */
  children?: ReactNode;
};

// Typing reports only rerender the dock bars, not the rest of the conversation.
function ConversationDockBars({
  room,
  threadId,
  threadOverview,
  areaRef,
  canCancelJobs,
  readOnly,
  focusConversation,
}: Pick<
  ConversationLayoutProps,
  | 'room'
  | 'threadId'
  | 'threadOverview'
  | 'areaRef'
  | 'canCancelJobs'
  | 'readOnly'
  | 'focusConversation'
>) {
  const collapsed = usePaneCollapsed();
  const typingScope = `${room.roomId}\0${threadId ?? ''}\0${threadOverview}\0${collapsed}`;
  const [typing, setTyping] = useState<{ scope: string; names?: readonly string[] }>({
    scope: typingScope,
  });
  // Do not give the next conversation the last one's names while its typing effect catches up.
  if (typing.scope !== typingScope) setTyping({ scope: typingScope });
  const onTypingNamesChange = useCallback(
    (names: readonly string[]) =>
      setTyping((current) => (current.scope === typingScope ? { ...current, names } : current)),
    [typingScope]
  );
  return (
    <div className={overlay.DockBars}>
      <RoomViewTyping
        room={room}
        threadId={threadId}
        threadOverview={threadOverview}
        containerRef={areaRef}
        onTypingNamesChange={onTypingNamesChange}
      />
      {/* A bar that throws hides itself, not the room; it tries again in the next conversation. */}
      <ErrorBoundary
        fallback={null}
        resetKeys={[room.roomId, threadId]}
        onError={(thrown: unknown, info) => {
          // eslint-disable-next-line no-console
          console.error('[background-jobs] the jobs bar failed', thrown);
          reportBoundaryError(thrown, info.componentStack);
        }}
      >
        <BackgroundJobsBar
          room={room}
          threadId={threadId ?? null}
          canCancel={canCancelJobs}
          readOnly={readOnly}
          focusConversation={focusConversation}
          typingNames={typing.names}
        />
      </ErrorBoundary>
    </div>
  );
}

/**
 * One conversation, the room's own messages or a thread, as the room page shows it: the timeline
 * under a floating header (when it has one) and a floating footer with the composer (or why
 * there is none), with the typing notice, background jobs, read receipts and the thread's
 * approvals above the composer. The room area and the thread view (`ThreadView`) both draw
 * through it, so a thread looks the same wherever it shows.
 */
export function ConversationLayout({
  room,
  threadId,
  threadOverview = false,
  areaRef,
  header,
  timeline,
  focusConversation,
  canCancelJobs,
  readOnly = false,
  passive = false,
  keyboardActive = true,
  bottomNotice = false,
  notice,
  composer,
  collapsed = false,
  keepAliveOnCollapse = false,
  keepComposerMounted = false,
  conversationRef,
  children,
}: ConversationLayoutProps) {
  const headerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const parentCollapsed = usePaneCollapsed();
  const parentPassive = usePassivePeek();
  const paneCollapsed = collapsed || parentCollapsed;
  const panePassive = passive || parentPassive;
  const shownHeader = !collapsed && header;
  // Keep a room the reader has seen warm, but do not build one behind a direct thread link.
  const [warmRoom, setWarmRoom] = useState<Room | null>(
    keepAliveOnCollapse && !collapsed ? room : null
  );
  if (keepAliveOnCollapse && !collapsed) {
    if (warmRoom !== room) setWarmRoom(room);
  } else if (warmRoom !== null && (!keepAliveOnCollapse || warmRoom !== room)) {
    setWarmRoom(null);
  }
  const keepTimelineMounted = !collapsed || (keepAliveOnCollapse && warmRoom === room);
  const attachHeader = useOverlayInsets(
    areaRef,
    headerRef,
    footerRef,
    dockRef,
    `${threadId ?? ''}|${collapsed}|${!!shownHeader}|${!!composer}`,
    collapsed && keepTimelineMounted
  );

  const loadedRows = useMemo(
    () => (threadId && !readOnly ? atom<LoadedThreadRows | undefined>(undefined) : undefined),
    [threadId, readOnly]
  );
  const timelineWithDock = (
    <ThreadApprovalProvider
      room={room}
      // A message not yet on the server has no approvals, and no relations to ask for.
      threadId={!readOnly && isConfirmedMatrixEventId(threadId) ? threadId : undefined}
      pendingThreadId={!readOnly && isLocalEchoEventId(threadId) ? threadId : undefined}
      focusConversation={focusConversation}
      passive={passive}
    >
      <Box grow="Yes" direction="Column" style={TIMELINE_STYLE}>
        {timeline}
      </Box>
      {!collapsed && (
        <div ref={dockRef} style={DOCK_STYLE} data-room-dock="true">
          <div className={overlay.DockRow}>
            <ConversationDockBars
              room={room}
              threadId={threadId}
              threadOverview={threadOverview}
              areaRef={areaRef}
              canCancelJobs={canCancelJobs && !readOnly}
              readOnly={readOnly}
              focusConversation={focusConversation}
            />
            <RoomViewFollowing room={room} threadId={threadId} />
          </div>
          {threadId && !readOnly && <ThreadApprovalQueue />}
        </div>
      )}
    </ThreadApprovalProvider>
  );

  return (
    <PaneCollapsedContext.Provider value={paneCollapsed}>
      <PassivePeekContext.Provider value={panePassive}>
        <div
          ref={areaRef}
          className={classNames(css.RoomArea, overlay.ComposerInsets)}
          {...{ [ROOM_AREA_ATTRIBUTE]: '' }}
          data-page-panel-sibling=""
          style={collapsed ? COLLAPSED_STYLE : AREA_STYLE}
        >
          {shownHeader && (
            // The element draws the header's surface; the row inside shows it and paints none.
            <div
              ref={attachHeader}
              data-room-header="true"
              data-glass-flat="true"
              className={classNames(
                overlay.Header,
                css.HeaderInShortArea,
                threadId && overlay.HeaderInThread
              )}
            >
              <SurfaceProvider value>{shownHeader(headerRef)}</SurfaceProvider>
            </div>
          )}
          {/* The element stays as the conversation goes: a plugin's cover keeps holding it. */}
          <div
            ref={conversationRef}
            style={CONVERSATION_STYLE}
            data-conversation-pane={
              keyboardActive && !paneCollapsed && !panePassive ? 'active' : 'inactive'
            }
          >
            <Activity mode={collapsed && keepAliveOnCollapse ? 'hidden' : 'visible'}>
              {keepTimelineMounted && (
                <LoadedThreadRowsContext.Provider value={loadedRows}>
                  {timelineWithDock}
                </LoadedThreadRowsContext.Provider>
              )}
            </Activity>
            {(!collapsed || keepComposerMounted) && (
              <>
                {bottomNotice && !paneCollapsed && !panePassive && (
                  <NoticeSlot
                    place="composer"
                    insetBlockEnd={`calc(${overlay.footerInset} + ${config.space.S300})`}
                  />
                )}
                {/* Outside the approval provider: opening a thread must not remount the composer. */}
                <div
                  ref={footerRef}
                  className={classNames(overlay.Footer, phone && overlay.FooterOnPhone)}
                  hidden={collapsed}
                  inert={collapsed}
                  data-room-footer="true"
                  data-footer-of={threadId ? 'thread' : 'room'}
                >
                  <div aria-hidden style={SELECTION_STOP_STYLE} />
                  {notice}
                  {composer}
                </div>
              </>
            )}
          </div>
          {children}
        </div>
      </PassivePeekContext.Provider>
    </PaneCollapsedContext.Provider>
  );
}
