import { Box, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useRoomThreadMode } from '../../../matrix/hooks/useRoomThreadMode';
import { SettingTile } from '../../../ui/SettingTile';
import { ChoiceButton } from '../../../ui/settings/ChoiceButton';
import type { RoomChoiceSettingDefinition } from '../../../preferences/roomSettingDefinitions';
import * as css from './RoomTextSettingTile.css';
import { useRoomSetting } from './useRoomSetting';

const STRINGS = 'featureUi.roomSettings.mindroom';

// The value exactly as sent: agents match a choice exactly, so a padded one is no choice for them.
const readExactValue = (content: unknown): string | undefined => {
  const value = (content as { value?: unknown } | undefined)?.value;
  return typeof value === 'string' ? value : undefined;
};

/** Read-only line naming the room's effective `io.mindroom.thread_mode`, when published. */
function EffectiveThreadModeLine({ roomId }: { roomId: string }) {
  const { t } = useTranslation();
  const mode = useRoomThreadMode(roomId, true);
  if (!mode) return null;
  return (
    <Text size="T200" priority="300">
      {t(`${STRINGS}.threadMode.effective`, {
        mode: t(`${STRINGS}.threadMode.effectiveModes.${mode}`),
      })}
    </Text>
  );
}

/**
 * A room setting with a few values: a menu that saves the choice as soon as it is picked, even
 * the one it shows, and shows the unset choice for a value it does not know. Read-only for those
 * who may not send `io.mindroom.room_settings`.
 */
export function RoomChoiceSettingTile({
  room,
  definition,
}: {
  room: Room;
  definition: RoomChoiceSettingDefinition;
}) {
  const { t } = useTranslation();
  const { canEdit, value, sending, failed, justSaved, write, clearFeedback } = useRoomSetting(
    room,
    definition.key,
    readExactValue
  );
  const label = t(definition.label);
  const known = definition.choices.some((choice) => choice.value === value);

  return (
    <Box direction="Column" gap="200" data-room-setting={definition.key}>
      <SettingTile
        title={label}
        description={t(definition.description)}
        after={
          <ChoiceButton
            label={label}
            value={known ? value : ''}
            choices={definition.choices.map((choice) => ({
              value: choice.value,
              label: t(choice.label),
            }))}
            onChoose={(next) => {
              // Picking the shown choice writes it too: a room without the event can still have
              // an override an older MindRoom stored, which Default must clear.
              clearFeedback();
              void write(next);
            }}
            disabled={!canEdit || sending}
          />
        }
      />
      {definition.showEffectiveThreadMode && <EffectiveThreadModeLine roomId={room.roomId} />}
      {/* The menu shows the new choice; this line says the save went through. */}
      <span role="status" className={css.VisuallyHidden}>
        {justSaved ? t(`${STRINGS}.saved`) : ''}
      </span>
      {failed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t(`${STRINGS}.saveFailed`)}
        </Text>
      )}
      {!canEdit && (
        <Text size="T200" priority="300">
          {t(`${STRINGS}.readOnly`)}
        </Text>
      )}
    </Box>
  );
}
