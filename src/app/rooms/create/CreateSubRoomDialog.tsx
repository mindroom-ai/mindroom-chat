import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { type FormEvent, useId, useState } from 'react';
import { Box, Spinner, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { CreateDialogFrame } from '../../ui/CreateDialogFrame';
import { ErrorDetail } from '../../ui/ErrorDetail';
import { revealDirectionControls } from '../../ui/directional';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { waitForJoinedRoom } from '../../matrix/waitForJoinedRoom';
import { useClientConfig } from '../../config/useClientConfig';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { describeError } from '../../lib/describeError';
import { useListRoomsRefusal } from './useListRoomsRefusal';
import { createSubRoom } from './createSubRoom';
import { getSpaceRoomPath } from '../../routes/pathUtils';

type CreateSubRoomDialogProps = {
  parent: Room;
  /** The space the parent is listed or open in, which the new room opens in too. */
  spaceId?: string;
  requestClose: () => void;
};

/**
 * New Sub-room: asks for a name and creates the sub-room of `parent` that `createSubRoom`
 * describes. The agents in `parent` join it on their own. It opens once sync has it.
 */
export function CreateSubRoomDialog({ parent, spaceId, requestClose }: CreateSubRoomDialogProps) {
  const { t } = useTranslation();
  const nameId = useId();
  const client = useMatrixClient();
  const navigate = useNavigate();
  const { navigateRoom } = useRoomNavigate();
  const { createRoom: policy } = useClientConfig();
  const parentName = revealDirectionControls(useRoomName(parent));
  // Who may no longer list rooms in the parent, since the menu offered this, gets the reason.
  const refusal = useListRoomsRefusal(parent);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<{ reason: unknown }>();

  const open = (roomId: string) => {
    if (!spaceId) navigateRoom(roomId);
    else {
      void navigate(
        getSpaceRoomPath(
          getCanonicalAliasOrRoomId(client, spaceId),
          getCanonicalAliasOrRoomId(client, roomId)
        )
      );
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || refusal) return;
    setError(undefined);
    setCreating(true);
    try {
      const roomId = await createSubRoom(parent, trimmed, policy);
      requestClose();
      waitForJoinedRoom(client, roomId).then(
        () => open(roomId),
        () => open(roomId)
      );
    } catch (reason) {
      setError({ reason });
      setCreating(false);
    }
  };

  return (
    <CreateDialogFrame title={t('featureUi.subRooms.newSubRoom')} requestClose={requestClose}>
      <Box
        as="form"
        grow="Yes"
        direction="Column"
        gap="500"
        onSubmit={(event: FormEvent<HTMLFormElement>) => void submit(event)}
      >
        <Text size="T300">{t('featureUi.subRooms.description', { name: parentName })}</Text>
        <Box direction="Column" gap="100">
          <Text as="label" htmlFor={nameId} size="L400">
            {t('featureUi.createRoom.name')}
          </Text>
          <TextField
            id={nameId}
            size="lg"
            disabled={creating}
            autoComplete="off"
            autoFocus
            required
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </Box>
        {refusal && (
          <Text size="T300" style={{ color: color.Critical.Main }}>
            {refusal}
          </Text>
        )}
        {error !== undefined && (
          <Text role="alert" size="T300" style={{ color: color.Critical.Main }}>
            {describeError(t, error.reason)}
            <ErrorDetail error={error.reason} />
          </Text>
        )}
        <KitButton
          fullWidth
          type="submit"
          tone="primary"
          size="xl"
          disabled={creating || !!refusal}
          before={creating ? <Spinner variant="Primary" fill="Solid" size="200" /> : undefined}
        >
          <Text as="span" size="B500">
            {t('featureUi.createRoom.create')}
          </Text>
        </KitButton>
      </Box>
    </CreateDialogFrame>
  );
}
