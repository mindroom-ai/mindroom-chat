import { type KeyboardEvent, type RefObject, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { hasOpenOverlay } from '../lib/openOverlay';
import { useAtomValue } from 'jotai';
import { RoomProvider, IsDirectRoomProvider } from '../matrix/hooks/useRoom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../matrix/state/mDirectList';
import {
  LocalRoomActionContext,
  useLocalRoomActionHandoff,
  type LocalRoomAction,
} from '../navigation/destinationContext';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { SecondThreadContext } from '../navigation/secondThread';
import { RoomMessageAnnouncer } from '../timeline/RoomMessageAnnouncer';
import { useInitializeOpenThread } from '../threads/useInitializeOpenThread';
import { focusOwnsTyping, startsMessage } from '../composer/typeToCompose';
import { useShortcut } from '../shortcuts/useShortcut';
import { ThreadContextBanner } from '../threads/ThreadContextBanner';
import { usePanelPresence } from '../ui/panels/panelPresence';
import {
  CONVERSATION_MIN_WIDTH,
  ResizablePanel,
  SIDE_PANEL_MAX_WIDTH,
} from '../ui/panels/ResizablePanel';
import { ThreadView } from './ThreadView';
import type { RoomTimelineProps } from '../timeline/RoomTimeline';
import { COLUMN_STYLE, SECOND_THREAD_DEFAULT_WIDTH } from './threadLayout';
import { noteThreadViewKey } from './useRoomEscapeReadReceipts';

const SECOND_THREAD_PANEL = 'second-thread-panel';

/** The focused splitter may still be mounted in the exiting shell. */
export const canReturnSecondThreadFocus = ({ ownerDocument }: HTMLElement): boolean => {
  const { activeElement, body } = ownerDocument;
  return (
    !hasOpenOverlay() &&
    (activeElement === body || !!activeElement?.closest(`[data-testid="${SECOND_THREAD_PANEL}"]`))
  );
};

/**
 * Tells `onGone` as B's view goes whether it held the focus (`ownsFocus`): rendered before the
 * view, its cleanup runs before any blur its going may bring.
 */
function FocusProbe({
  ownsFocus,
  onGone,
}: {
  ownsFocus: RefObject<boolean>;
  onGone: (hadFocus: boolean) => void;
}) {
  const gone = useRef(onGone);
  gone.current = onGone;
  useLayoutEffect(() => () => gone.current(!!ownsFocus.current), [ownsFocus]);
  return null;
}

export function useSecondThreadFocus(onGone: (hadFocus: boolean) => void) {
  // React focus events include portaled menus and dialogs, not just DOM descendants.
  const ownsFocus = useRef(false);
  return {
    ownsFocus,
    probe: <FocusProbe ownsFocus={ownsFocus} onGone={onGone} />,
    onFocus: () => {
      ownsFocus.current = true;
    },
    onBlur: () => {
      ownsFocus.current = false;
    },
  };
}

/**
 * A second thread (B) beside the one the room page shows, in a side panel of its own: its banner
 * with a Close button, its timeline and its composer. Typing on no field in it goes to its composer,
 * and Escape in it marks it read. It takes the focus with `autoFocus` (an explicit Open in second
 * column). Closing, it moves out as an empty shell: the thread's view goes at once, so nothing
 * reads, sends or shows it as seen once it is no longer the room's second thread.
 */
export function SecondThreadPanel({
  room,
  threadId,
  autoFocus,
  verified,
  onClose,
  openInHost,
  onSwap,
  onExpand,
  onGone,
  widthKey,
  onAskOnTheSide,
}: {
  room: Room;
  threadId: string;
  autoFocus: boolean;
  verified: boolean;
  onClose: () => void;
  /** Handles actions when the kept thread belongs to the room hosting it. */
  openInHost?: (action: LocalRoomAction) => void;
  onSwap?: () => void;
  onExpand: () => void;
  /** As B's view goes (closed, or no longer the room's second thread): whether it held the focus. */
  onGone: (hadFocus: boolean) => void;
  widthKey: string;
  onAskOnTheSide?: RoomTimelineProps['onAskOnTheSide'];
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const handoff = useLocalRoomActionHandoff(useRoomNavigate());
  const direct = useAtomValue(mDirectAtom).has(room.roomId);
  const columnRef = useRef<HTMLDivElement>(null);
  const focusComposer = useRef<() => void>(undefined);
  const { ownsFocus, probe, onFocus, onBlur } = useSecondThreadFocus(onGone);
  const closing = usePanelPresence()?.phase === 'exit';
  useInitializeOpenThread(room, closing ? undefined : threadId);

  // The room's shortcut may register again after this panel replaces one that filled the room.
  useShortcut(
    'focusComposer',
    () => {
      if (closing || !verified || !ownsFocus.current || focusOwnsTyping() || !focusComposer.current)
        return false;
      focusComposer.current();
      return true;
    },
    true,
    { priority: 1 }
  );

  const handleKeyDown = (evt: KeyboardEvent<HTMLDivElement>) => {
    if (closing) return;
    noteThreadViewKey(evt, room.roomId, threadId);
    if (!verified || evt.defaultPrevented || !startsMessage(evt.nativeEvent)) return;
    focusComposer.current?.();
  };

  const openSource = (action: LocalRoomAction) => {
    if (action.roomId !== room.roomId) return;
    if (openInHost) openInHost(action);
    else
      handoff(
        { ...action, threadId: action.id === 'triggers' ? threadId : action.threadId },
        'return'
      );
  };

  const panel = (
    <ResizablePanel
      side="end"
      storageKey={widthKey}
      defaultWidth={SECOND_THREAD_DEFAULT_WIDTH}
      minContentWidth={CONVERSATION_MIN_WIDTH}
      minPanelWidth={CONVERSATION_MIN_WIDTH}
      maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
      resizeLabel={t('thread.resizeSecond')}
      collapseLabel={t('thread.close')}
      onCollapse={onClose}
      testId={SECOND_THREAD_PANEL}
      onKeyDown={handleKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <div ref={columnRef} style={COLUMN_STYLE} role="region" aria-label={t('thread.second')}>
        {!closing && probe}
        {!closing && (
          <RoomProvider value={room}>
            <IsDirectRoomProvider value={direct}>
              <SecondThreadContext value={undefined}>
                {verified && (
                  <RoomMessageAnnouncer
                    room={room}
                    threadId={threadId}
                    myUserId={mx.getSafeUserId()}
                  />
                )}
                <ThreadView
                  key={`${room.roomId}:${threadId}`}
                  appOwned
                  findPanePriority={0}
                  room={room}
                  threadId={threadId}
                  header={
                    <ThreadContextBanner
                      room={room}
                      threadId={threadId}
                      onExitThread={onClose}
                      onClose={onClose}
                      sourceName={openInHost ? undefined : room.name}
                      onSwap={verified ? onSwap : undefined}
                      onExpand={verified ? onExpand : undefined}
                    />
                  }
                  autoFocus={autoFocus}
                  onAskOnTheSide={onAskOnTheSide}
                  focusRef={focusComposer}
                  loadingRoot={!verified}
                  onThreadHistoryUnavailable={onClose}
                  fileDropContainerRef={columnRef}
                />
              </SecondThreadContext>
            </IsDirectRoomProvider>
          </RoomProvider>
        )}
      </div>
    </ResizablePanel>
  );
  return <LocalRoomActionContext value={openSource}>{panel}</LocalRoomActionContext>;
}
