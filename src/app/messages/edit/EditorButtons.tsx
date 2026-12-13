import { useTranslation } from 'react-i18next';
import { Box, Button, Spinner, Text } from 'folds';

export function EditorButtons({
  busy,
  onSave,
  onCancel,
}: {
  busy: boolean;
  onSave?: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box gap="200" alignItems="Center">
      {onSave && (
        <Button
          type="button"
          size="300"
          radii="300"
          variant="Primary"
          disabled={busy}
          before={busy ? <Spinner size="50" variant="Primary" fill="Solid" /> : undefined}
          onClick={onSave}
        >
          <Text size="B300">{t('featureUi.room.message.messageEditor.save')}</Text>
        </Button>
      )}
      <Button
        type="button"
        size="300"
        radii="300"
        variant="Secondary"
        fill="Soft"
        disabled={busy}
        onClick={onCancel}
      >
        <Text size="B300">{t('featureUi.room.message.messageEditor.cancel')}</Text>
      </Button>
    </Box>
  );
}
