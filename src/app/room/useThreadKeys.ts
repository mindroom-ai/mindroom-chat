import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { useStore } from 'jotai';
import {
  conversationBehindPanelAtom,
  conversationHiddenAtom,
  conversationOutOfSightAtom,
} from '../navigation/conversationCover';
import type { RoomViewMode } from '../navigation/roomViewMode';
import { getSecondThreadKeyTarget } from '../navigation/secondThread';
import { fieldStateOf } from '../shortcuts/shortcuts';
import { useShortcut } from '../shortcuts/useShortcut';
import type { ThreadStepActions } from '../threads/ThreadBannerChrome';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import {
  compactCardsIn,
  compactViewOf,
  focusCardBeside,
  focusedCompactCard,
} from '../threads/overview/compactCardKeys';

type UseThreadKeysOptions = {
  roomId: string;
  /** The room's own area, which holds its Compact cards. */
  areaRef: RefObject<HTMLElement | null>;
  openThreadId: string | undefined;
  viewMode: RoomViewMode;
  threadSteps?: ThreadStepActions;
  onOpenThread: (threadId: string) => void;
  onExitThread: (byKey?: true) => void;
  onFocusComposer: () => void;
  /** Moves the focus into the open thread, beside the cards. */
  onFocusThread: () => void;
};

/**
 * The keys that go into a thread and out of it. Alt and the right arrow goes one level in: from
 * the room to its Compact cards (the card of the thread just left, or the first in view), and
 * from the focused card into its thread. Alt and the left arrow goes one level out: from the open
 * thread to its card, and from a focused card to the composer. Where no cards show, Alt and the
 * right arrow opens the thread just left again. ⌘ (Ctrl elsewhere), Alt and the up or down arrow
 * moves the focus through the cards, from outside them to the card beside the open thread's or
 * that of the thread just left. In a full-page thread opened from a list, they step through the
 * order from that visit instead, without taking the keys from a composer with text.
 *
 * Returns how the page gives away the focus a closed thread left: `otherwise` runs unless the
 * card of a thread these keys left takes it, at once or after the pass that card shows in.
 */
export const useThreadKeys = ({
  roomId,
  areaRef,
  openThreadId,
  viewMode,
  threadSteps,
  onOpenThread,
  onExitThread,
  onFocusComposer,
  onFocusThread,
}: UseThreadKeysOptions): ((otherwise: () => void) => void) => {
  const store = useStore();
  // The cards under a thread that fills the page are gone; a cover or a panel hides the rest.
  const cards = () => (store.get(conversationHiddenAtom) ? [] : compactCardsIn(areaRef.current));
  const threadHidden = () => store.get(conversationBehindPanelAtom);
  const leftThreadId = () => {
    const left = store.get(lastExitedThreadAtom);
    return left?.roomId === roomId ? left.threadId : undefined;
  };

  const step = (event: KeyboardEvent, direction: -1 | 1): boolean => {
    if (threadSteps) {
      if (getSecondThreadKeyTarget(event) || fieldStateOf(event.target) === 'text') return false;
      return (direction < 0 ? threadSteps.previous : threadSteps.next)?.() ?? false;
    }
    const area = areaRef.current;
    const roomView = area?.querySelector('[data-compact-room-view]');
    const focused = area?.ownerDocument.activeElement;
    // A list handles its own card keys. The room can also re-enter from its list container.
    if (
      store.get(conversationOutOfSightAtom) ||
      (event.target !== roomView && compactViewOf(event.target)) ||
      (focused !== roomView && compactViewOf(focused)) ||
      (focused === roomView && roomView?.closest('[inert], [hidden], [aria-hidden="true"]'))
    )
      return false;
    return focusCardBeside(area, openThreadId ?? leftThreadId(), direction);
  };
  useShortcut('previousThread', (event) => step(event, -1));
  useShortcut('nextThread', (event) => step(event, 1));

  useShortcut('openThread', () => {
    const shown = cards();
    const focused = focusedCompactCard(areaRef.current);
    if (focused && shown.includes(focused)) {
      // The open thread's own card, beside it: in is the thread, which a click would not focus.
      if (focused.dataset.threadRootId === openThreadId) onFocusThread();
      else focused.click();
      return true;
    }
    if (openThreadId) return false;
    const left = leftThreadId();
    if (shown.length > 0) return focusCardBeside(areaRef.current, left, 0);
    if (!left || viewMode === 'classic' || store.get(conversationHiddenAtom)) return false;
    onOpenThread(left);
    return true;
  });

  // The thread these keys left: its card takes the focus once the room shows without the thread,
  // which a step back in the browser's history does a moment after the key. Not from a control
  // the reader went to meanwhile: the focus moves only from where it was at the key, or from the
  // page, where the closed thread left it.
  const leftByKey = useRef<{ threadId: string; focused: Element | null }>(undefined);
  const awaitedCard = useRef<{ otherwise?: () => void }>(undefined);
  const shownThreadId = useRef(openThreadId);
  useEffect(() => {
    const closed = shownThreadId.current;
    shownThreadId.current = openThreadId;
    if (openThreadId === closed) return;
    const left = leftByKey.current;
    leftByKey.current = undefined;
    if (openThreadId || !left || left.threadId !== closed) return;
    const doc = areaRef.current?.ownerDocument;
    if (!doc) return;
    const unclaimed = () =>
      !doc.activeElement || doc.activeElement === doc.body || doc.activeElement === left.focused;
    const focusCard = () =>
      !store.get(conversationHiddenAtom) &&
      focusCardBeside(areaRef.current, left.threadId, 0, true);
    if (!unclaimed() || focusCard()) return;
    // A Compact list that takes the place of a thread that filled the page shows its cards a
    // pass after this effect, in the same task (`RoomTimeline`). The focus goes once, then: to
    // the card, or as the page gives it (`unlessCardTakesFocus`), and not from a control that
    // took it meanwhile.
    const wait: { otherwise?: () => void } = {};
    awaitedCard.current = wait;
    queueMicrotask(() => {
      if (awaitedCard.current === wait) awaitedCard.current = undefined;
      if (!(unclaimed() && focusCard())) wait.otherwise?.();
    });
  });

  useShortcut('leaveThread', (event) => {
    if (openThreadId) {
      if (threadHidden()) return false;
      if (getSecondThreadKeyTarget(event)) {
        leftByKey.current = undefined;
        onExitThread();
        return true;
      }
      leftByKey.current = {
        threadId: openThreadId,
        focused: areaRef.current?.ownerDocument.activeElement ?? null,
      };
      onExitThread(event.target ? true : undefined);
      return true;
    }
    const focused = focusedCompactCard(areaRef.current);
    if (!focused || !cards().includes(focused)) return false;
    onFocusComposer();
    // A room without a composer has nowhere out: the keys stay the browser's.
    return focusedCompactCard(areaRef.current) !== focused;
  });

  return useCallback((otherwise) => {
    if (awaitedCard.current) awaitedCard.current.otherwise = otherwise;
    else otherwise();
  }, []);
};
