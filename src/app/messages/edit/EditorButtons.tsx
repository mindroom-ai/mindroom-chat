import { KitButton } from '../../ui/kit/Button';
import { useTranslation } from 'react-i18next';
import { Box, Spinner, Text } from 'folds';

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
        <KitButton
          type="button"
          tone="primary"
          disabled={busy}
          before={busy ? <Spinner size="50" variant="Primary" fill="Solid" /> : undefined}
          onClick={onSave}
        >
          <Text as="span" size="B300">
            {t('featureUi.room.message.messageEditor.save')}
          </Text>
        </KitButton>
      )}
      <KitButton type="button" disabled={busy} onClick={onCancel}>
        <Text as="span" size="B300">
          {t('featureUi.room.message.messageEditor.cancel')}
        </Text>
      </KitButton>
    </Box>
  );
}
