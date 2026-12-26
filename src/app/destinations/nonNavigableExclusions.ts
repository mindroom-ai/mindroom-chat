import * as paths from '../routes/paths';
import type { NonNavigableReason } from './destinationRegistry';

/** Navigation to these surfaces already has a different owner, or would not be read-only. */
export const NON_NAVIGABLE_UI_EXCLUSIONS = {
  routes: {
    [paths.ROOT_PATH]: 'ingress',
    [paths.LOGIN_PATH]: 'sensitive',
    [paths.REGISTER_PATH]: 'sensitive',
    [paths.RESET_PASSWORD_PATH]: 'sensitive',
    [paths.CONNECT_PATH]: 'sensitive',
    [paths.INVITE_PATH]: 'sensitive',
    [paths.QUICK_CAPTURE_PATH]: 'ephemeral',
    [paths.SHELL_APPROVAL_PATH]: 'sensitive',
    [paths.SETTINGS_PATH]: 'ingress',
    [paths.UI_DESTINATION_PATH]: 'ingress',
    [paths.CONNECTIONS_ALIAS_PATH]: 'sensitive',
    '/inbox/*': 'ingress',
    '*': 'ingress',
    [paths.PLUGIN_ROOT_PATH]: 'ingress',
    [paths.HOME_ROOM_PATH]: 'matrix-route',
    [paths.DIRECT_ROOM_PATH]: 'matrix-route',
    [paths.THREADS_ROOM_PATH]: 'matrix-route',
    [paths.ACTIVITY_ROOM_PATH]: 'matrix-route',
    [paths.ROOM_LINK_PATH]: 'matrix-route',
    [paths.SPACE_PATH]: 'matrix-route',
    [paths.SPACE_LOBBY_PATH]: 'matrix-route',
    [paths.SPACE_ROOM_PATH]: 'matrix-route',
    [paths.SPACE_SEARCH_PATH]: 'matrix-route',
    [paths.SPACE_THREADS_PATH]: 'matrix-route',
    [paths.EXPLORE_SERVER_PATH]: 'matrix-route',
  } satisfies Record<string, NonNavigableReason>,
  atoms: {
    callPanelRequestAtom: 'ephemeral',
    callPanelRoomAtom: 'ephemeral',
    conversationBehindPanelAtom: 'ephemeral',
    desktopProfilesModalAtom: 'sensitive',
    ignoredThreadsOverlayAtom: 'ephemeral',
    phoneSheetOpenAtom: 'ephemeral',
    phoneSheetSlotAtom: 'ephemeral',
    recoveryDialogAtom: 'sensitive',
    transcriptPanelAtom: 'ephemeral',
  } satisfies Record<string, NonNavigableReason>,
} as const;
