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
import { queuePanelFocusHandOff } from './window/panelFocusHandOff';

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
      const moveSource = queuePanelFocusHandOff(store, doc, homeRoomId);
      if (drawerOpen) {
        doc.defaultView?.requestAnimationFrame(() => {
          moveSource(doc.getElementById(PHONE_NAV_MENU_BUTTON_ID));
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
