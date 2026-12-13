import { useTranslation } from 'react-i18next';
import { Icons } from 'folds';
import { MenuEntry } from '../../ui/MenuEntry';
import type { SavedMessage } from './savedMessages';
import { useIsMessageSaved, useToggleSaveMessage } from './useSavedMessages';

export function MessageSaveItem({
  reference,
  onClose,
}: {
  reference: Omit<SavedMessage, 'saved_at'>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const saved = useIsMessageSaved(reference.event_id);
  const { toggleSave, pending, error } = useToggleSaveMessage(reference.event_id);
  const handleToggle = async () => {
    if (await toggleSave(reference)) onClose();
  };
  return (
    <MenuEntry
      label={saved ? t('featureUi.savedMessages.unsave') : t('featureUi.savedMessages.save')}
      icon={error ? Icons.Warning : Icons.Bookmark}
      description={error && t(`featureUi.savedMessages.${error}`)}
      critical={!!error}
      disabled={pending}
      onSelect={() => void handleToggle()}
    />
  );
}
