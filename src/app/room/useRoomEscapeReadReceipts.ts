import { type KeyboardEvent as ReactKeyboardEvent, useCallback } from 'react';
import { matchesHotkey } from '../shortcuts/shortcuts';
import { useStore } from 'jotai';
import { useKeyDown } from '../lib/hooks/useKeyDown';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { markMainTimelineAsRead, markThreadAsRead } from '../notifications/readReceipts';
import { conversationOutOfSightAtom } from '../navigation/conversationCover';
import { ROOM_MESSAGES_VIEW, shownConversationViewsAtom } from '../navigation/conversationView';
import { type ThreadDragData } from '../navigation/secondThread';
import { phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';

// Keys pressed in the thread's column, as its React tree sees them: on its resize handle too, and
// in the menus and dialogs it opens, which render outside it on the page.
const threadColumnKeys = new WeakSet<Event>();
export const noteThreadColumnKey = (evt: ReactKeyboardEvent): void => {
  threadColumnKeys.add(evt.nativeEvent);
};
export const isThreadColumnKey = (evt: Event): boolean => threadColumnKeys.has(evt);

// Keys pressed in a view of another thread on the page (the second thread beside the open one),
// with that thread: Escape there marks it read.
const threadViewKeys = new WeakMap<Event, ThreadDragData>();
export const noteThreadViewKey = (
  evt: ReactKeyboardEvent,
  roomId: string,
  rootId: string
): void => {
  threadViewKeys.set(evt.nativeEvent, { roomId, rootId });
};

const readSecondThread = (
  evt: KeyboardEvent,
  mx: ReturnType<typeof useMatrixClient>,
  store: ReturnType<typeof useStore>,
  hideActivity: boolean
) => {
  const thread = threadViewKeys.get(evt);
  if (!thread || !matchesHotkey('escape', evt)) return false;
  if (
    !store.get(phoneNavDrawerOpenAtom) &&
    store
      .get(shownConversationViewsAtom)
      .some((place) => place.roomId === thread.roomId && place.threadId === thread.rootId)
  )
    void markThreadAsRead(mx, thread.roomId, thread.rootId, hideActivity);
  return true;
};

/** The overview owns no main conversation to mark read. */
export const useOverviewEscapeReadReceipts = (enabled: boolean, hideActivity: boolean): void => {
  const mx = useMatrixClient();
  const store = useStore();
  useKeyDown(
    enabled ? window : undefined,
    useCallback(
      (evt) => {
        readSecondThread(evt, mx, store, hideActivity);
      },
      [hideActivity, mx, store]
    )
  );
};

type UseRoomEscapeReadReceiptsOptions = {
  hideActivity: boolean;
  roomId: string;
  threadId?: string;
};

export const useRoomEscapeReadReceipts = ({
  hideActivity,
  roomId,
  threadId,
}: UseRoomEscapeReadReceiptsOptions): void => {
  const mx = useMatrixClient();
  const store = useStore();

  // Escape marks the conversation as read, wherever the focus is on the page: an open thread, or
  // else the room's own messages, never its threads; beside the thread's column, the messages
  // unless the key was pressed in the column.
  useKeyDown(
    window,
    useCallback(
      (evt: KeyboardEvent) => {
        // Whether a view of the thread `id` of its own shows, as the room page's column does
        // while the page's own conversation is hidden, under a plugin's cover or under that column.
        const shows = (id: string | undefined) =>
          !!id &&
          !store.get(phoneNavDrawerOpenAtom) &&
          store
            .get(shownConversationViewsAtom)
            .some((place) => place.roomId === roomId && place.threadId === id);
        if (readSecondThread(evt, mx, store, hideActivity)) return;
        const threadShows = shows(threadId);
        if (store.get(conversationOutOfSightAtom) && !threadShows) return;
        if (!matchesHotkey('escape', evt)) return;
        // Beside the thread's column, Escape outside the column is the room's messages'. The column
        // noted the key as it passed, wherever the focus shortcut has moved the focus since.
        const messagesBeside = store
          .get(shownConversationViewsAtom)
          .some((place) => place.roomId === roomId && place.view === ROOM_MESSAGES_VIEW);
        if (threadId && (!messagesBeside || threadColumnKeys.has(evt))) {
          void markThreadAsRead(mx, roomId, threadId, hideActivity);
          return;
        }
        void markMainTimelineAsRead(mx, roomId, hideActivity);
      },
      [hideActivity, mx, roomId, store, threadId]
    )
  );
};
