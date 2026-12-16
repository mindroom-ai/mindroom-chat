import { Icons, Text, color } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { StateEvent } from '../matrix/types/room';
import { AsyncStatus, useAsyncCallback } from '../lib/hooks/useAsyncCallback';
import { MenuEntry } from '../ui/MenuEntry';
import { ActionDialog } from '../ui/ActionDialog';
import { ErrorDetail } from '../ui/ErrorDetail';
import { KitButton } from '../ui/kit/Button';
import { SheetActions } from '../ui/kit/PropertyList';
import { ownDirectionLine, revealDirectionControls } from '../ui/directional';
import type { RoomActionDialog } from './useRoomActionDialog';

export function TakeOffParentEntry({
  roomId,
  roomLabel,
  parent,
  refusal,
  close,
  showDialog,
}: {
  roomId: string;
  roomLabel?: string;
  parent: Room;
  refusal?: string;
  close: () => void;
  showDialog: (dialog: RoomActionDialog) => void;
}) {
  const { t } = useTranslation();
  const label = t('featureUi.subRooms.takeOff', { name: revealDirectionControls(parent.name) });
  return (
    <MenuEntry
      icon={Icons.ArrowGoLeft}
      directional
      label={label}
      disabledReason={refusal}
      onSelect={() => {
        close();
        showDialog((done) => (
          <RemoveListing
            label={label}
            parentId={parent.roomId}
            roomId={roomId}
            roomLabel={roomLabel}
            close={done}
          />
        ));
      }}
    />
  );
}

function RemoveListing({
  label,
  parentId,
  roomId,
  roomLabel,
  close,
}: {
  label: string;
  parentId: string;
  roomId: string;
  roomLabel?: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  // Only clear the listing. MindRoom's agents use the child's own parent link to detect removal.
  const [state, remove] = useAsyncCallback(() =>
    client.sendStateEvent(parentId, StateEvent.SpaceChild as never, {} as never, roomId)
  );
  const busy = state.status === AsyncStatus.Loading;
  return (
    <ActionDialog label={label} busy={busy} onClose={close}>
      <Text size="L400" {...ownDirectionLine}>
        {revealDirectionControls(roomLabel ?? t('sharedUi.roomCard.unnamedRoom'))}
      </Text>
      {!roomLabel && (
        <Text as="bdi" dir="ltr" size="T200" priority="300" style={{ overflowWrap: 'anywhere' }}>
          {revealDirectionControls(roomId)}
        </Text>
      )}
      <Text size="T300">{t('featureUi.subRooms.removeDescription')}</Text>
      {state.status === AsyncStatus.Error && (
        <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
          {t('featureUi.subRooms.removeFailed')}
          <ErrorDetail error={state.error} />
        </Text>
      )}
      <SheetActions layout="stacked">
        <KitButton
          tone="critical"
          fill="Solid"
          disabled={busy}
          onClick={() => {
            void remove().then(close, () => undefined);
          }}
        >
          {t('featureUi.subRooms.removeListing')}
        </KitButton>
        <KitButton disabled={busy} onClick={close}>
          {t('sharedUi.roomCard.cancel')}
        </KitButton>
      </SheetActions>
    </ActionDialog>
  );
}
