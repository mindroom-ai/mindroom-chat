import { lazy, Suspense } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { roomDestinationDialogAtom } from '../navigation/roomDestinationDialogs';
import { useResolvedRoomIdOrAlias } from '../navigation/useResolvedRoomIdOrAlias';
import { useRoomRouteParams } from '../navigation/useRoomRouteParams';
import { RoomPinMenu } from '../messages/pins/RoomPinMenu';
import { ActionDialog } from '../ui/ActionDialog';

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

export function RoomDestinationDialogs({ room, threadId }: { room: Room; threadId?: string }) {
  const { t } = useTranslation();
  const { spaceIdOrAlias } = useRoomRouteParams();
  const { roomId: spaceId } = useResolvedRoomIdOrAlias(spaceIdOrAlias);
  const [target, setTarget] = useAtom(roomDestinationDialogAtom);
  if (target?.roomId !== room.roomId) return null;
  const close = () => setTarget((current) => (current === target ? undefined : current));
  let dialog;
  switch (target.id) {
    case 'room/dialog/invite':
      dialog = <InviteUserPrompt room={room} requestClose={close} />;
      break;
    case 'room/dialog/jump-to-time':
      dialog = <JumpToTime room={room} threadId={threadId} requestClose={close} />;
      break;
    case 'room/dialog/new-sub-room':
      dialog = <CreateSubRoomDialog parent={room} spaceId={spaceId} requestClose={close} />;
      break;
    case 'room/dialog/pins':
      if (target.opener) return null;
      dialog = (
        <ActionDialog label={t('featureUi.destinations.pins')} busy={false} onClose={close}>
          <RoomPinMenu room={room} requestClose={close} />
        </ActionDialog>
      );
      break;
  }
  return <Suspense fallback={null}>{dialog}</Suspense>;
}
