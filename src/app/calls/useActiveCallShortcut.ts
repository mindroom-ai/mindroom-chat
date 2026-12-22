import { useStore } from 'jotai';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Icons } from 'folds';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomName } from '../matrix/hooks/useRoomMeta';
import { PHONE_NAV_MENU_BUTTON_ID, phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';
import { skipActiveLiveSlide } from '../navigation/phonePageSlide';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import { revealDirectionControls } from '../ui/directional';
import {
  activeCallAtom,
  callHomeRoomId,
  callPanelRequestAtom,
  callPanelRoomAtom,
  useCallState,
  type ActiveCall,
} from './callStore';
import { focusHandOffAtom, type FocusHandOff } from './window/callWindowState';

const FOCUS_HAND_OFF_TIMEOUT_MS = 5_000;

/** What the rail and phone shortcuts show, and how they return to the call panel. */
export function useActiveCallShortcut(active: ActiveCall) {
  const { t } = useTranslation();
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();
  const store = useStore();
  const mx = useMatrixClient();
  const here = useSelectedRoom();
  const location = useLocation();
  const { microphone, participants } = useCallState(active.call);
  const homeRoomId = callHomeRoomId(active);
  const name = revealDirectionControls(useRoomName(mx.getRoom(homeRoomId) ?? active.call.room));

  /** `button` is the one pressed; the keyboard shortcut has none and leaves the focus as it is. */
  const openHome = (button?: HTMLButtonElement) => {
    if (store.get(activeCallAtom) !== active) return;
    skipActiveLiveSlide();
    const doc = button?.ownerDocument ?? document;
    const focused = doc.activeElement;
    const drawerOpen = store.get(phoneNavDrawerOpenAtom);
    const threadId = active.origin?.threadId;
    const alreadyThere =
      here === homeRoomId &&
      (!threadId || new URLSearchParams(location.search).get('threadId') === threadId);
    // Establish the source for touch and assistive clicks too.
    if (doc.activeElement === focused || doc.activeElement === doc.body) {
      button?.focus({ preventScroll: true });
      let pending: FocusHandOff = { to: 'panel', roomId: homeRoomId, from: doc.activeElement };
      const cancel = () => {
        if (store.get(focusHandOffAtom) !== pending) return;
        store.set(focusHandOffAtom, undefined);
      };
      const focusChanged = () => {
        const now = doc.activeElement;
        if (now === pending.from || now === doc.body) return;
        // The thread this opens beside the messages focuses its composer (ThreadView): no move of
        // the person's, whose key or pointer press has cancelled the hand-off by then.
        if (now?.matches('[data-editable-name="RoomInput"]')) {
          pending = { ...pending, from: now };
          store.set(focusHandOffAtom, pending);
        } else cancel();
      };
      const pressed = (event: Event) => {
        if (!(event instanceof KeyboardEvent && event.repeat)) cancel();
      };
      const timeout = doc.defaultView?.setTimeout(cancel, FOCUS_HAND_OFF_TIMEOUT_MS);
      doc.addEventListener('focusin', focusChanged);
      doc.addEventListener('keydown', pressed, true);
      doc.addEventListener('pointerdown', pressed, true);
      doc.defaultView?.addEventListener('popstate', cancel);
      const stopDrawer = store.sub(phoneNavDrawerOpenAtom, () => {
        if (store.get(phoneNavDrawerOpenAtom)) cancel();
      });
      store.set(focusHandOffAtom, pending);
      const stop = store.sub(focusHandOffAtom, () => {
        if (store.get(focusHandOffAtom) === pending) return;
        doc.defaultView?.clearTimeout(timeout);
        doc.removeEventListener('focusin', focusChanged);
        doc.removeEventListener('keydown', pressed, true);
        doc.removeEventListener('pointerdown', pressed, true);
        doc.defaultView?.removeEventListener('popstate', cancel);
        stopDrawer();
        stop();
      });
      if (drawerOpen) {
        // The menu is a temporary landing spot if the heading needs longer to mount.
        doc.defaultView?.requestAnimationFrame(() => {
          const menu = doc.getElementById(PHONE_NAV_MENU_BUTTON_ID);
          const current = doc.activeElement;
          if (
            !menu ||
            store.get(focusHandOffAtom) !== pending ||
            (current !== pending.from && current !== doc.body)
          )
            return;
          pending = { ...pending, from: menu };
          store.set(focusHandOffAtom, pending);
          menu.focus({ preventScroll: true });
        });
      }
    }
    store.set(phoneNavDrawerOpenAtom, false);
    store.set(callPanelRoomAtom, homeRoomId);
    store.set(callPanelRequestAtom, { roomId: homeRoomId });
    if (alreadyThere) return;
    if (threadId) navigateRoomThread(homeRoomId, threadId);
    else navigateRoom(homeRoomId);
  };

  return {
    label: t('featureUi.calls.rail.returnToCall', { room: name }),
    icon: microphone ? Icons.Phone : Icons.MicMute,
    speaking: participants.some((participant) => participant.speaking),
    microphone,
    openHome,
  };
}
