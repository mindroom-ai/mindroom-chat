import { lazy } from 'react';
import type { Room } from 'matrix-js-sdk';
import type { DestinationId } from '../destinations/destinationRegistry';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import type { IPowerLevels } from '../matrix/hooks/usePowerLevels';
import { useOffersSubRooms } from '../matrix/state/subRooms';
import { useListRoomsRefusal } from '../rooms/create/useListRoomsRefusal';
import type { RoomActionDialog } from './useRoomActionDialog';

const InviteUserPrompt = lazy(() =>
  import('../members/invite/InviteUserPrompt').then((module) => ({
    default: module.InviteUserPrompt,
  }))
);
const JumpToTime = lazy(() =>
  import('../timeline/jump-to-time/JumpToTime').then((module) => ({ default: module.JumpToTime }))
);
const CreateSubRoomDialog = lazy(() =>
  import('../rooms/create/CreateSubRoomDialog').then((module) => ({
    default: module.CreateSubRoomDialog,
  }))
);

export const ROOM_ACTION_DIALOGS = {
  invite: 'room/dialog/invite',
  newSubRoom: 'room/dialog/new-sub-room',
  jumpToTime: 'room/dialog/jump-to-time',
} as const satisfies Record<string, DestinationId>;

export type RoomActionDialogId = (typeof ROOM_ACTION_DIALOGS)[keyof typeof ROOM_ACTION_DIALOGS];
type DialogContext = { room: Room; spaceId?: string; threadId?: string; opener?: HTMLButtonElement };

export function useRoomInviteAllowed(room: Room, ownUserId: string, powerLevels: IPowerLevels) {
  return useRoomPermissions(useRoomCreators(room), powerLevels).action('invite', ownUserId);
}

export function useNewSubRoomAvailability(room: Room) {
  const offered = useOffersSubRooms(room);
  const refusal = useListRoomsRefusal(room);
  return { offered, refusal };
}

const renderers: Record<RoomActionDialogId, (context: DialogContext) => RoomActionDialog> = {
  [ROOM_ACTION_DIALOGS.invite]: ({ room }) => (close) => (
    <InviteUserPrompt room={room} requestClose={close} />
  ),
  [ROOM_ACTION_DIALOGS.newSubRoom]: ({ room, spaceId }) => (close) => (
    <CreateSubRoomDialog parent={room} spaceId={spaceId} requestClose={close} />
  ),
  [ROOM_ACTION_DIALOGS.jumpToTime]: ({ room, threadId }) => (close) => (
    <JumpToTime room={room} threadId={threadId} requestClose={close} />
  ),
};

/** Both a local menu and a validated link open the same dialog, in their own presentation slot. */
export function openRoomActionDestination(
  id: string,
  context: DialogContext,
  showDialog: (dialog: RoomActionDialog) => void
): boolean {
  if (!Object.hasOwn(renderers, id)) return false;
  const render = renderers[id as RoomActionDialogId](context);
  const { opener } = context;
  showDialog((close) =>
    render(() => {
      close();
      if (!opener?.isConnected) return;
      // The dialog's trap gives up focus first. Do not move focus already taken by another view.
      requestAnimationFrame(() => {
        const { activeElement, body } = opener.ownerDocument;
        if (activeElement === body && opener.getClientRects().length > 0)
          opener.focus({ preventScroll: true });
      });
    })
  );
  return true;
}
