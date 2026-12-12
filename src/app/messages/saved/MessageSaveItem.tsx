import { Icons } from 'folds';
import { MenuEntry } from '../../ui/MenuEntry';
import type { SavedMessage } from './savedMessages';
import { savedMessageStrings as strings } from './strings';
import { useIsMessageSaved, useToggleSaveMessage } from './useSavedMessages';

export function MessageSaveItem({
  reference,
  onClose,
}: {
  reference: Omit<SavedMessage, 'saved_at'>;
  onClose: () => void;
}) {
  const saved = useIsMessageSaved(reference.event_id);
  const { toggleSave, pending, error } = useToggleSaveMessage(reference.event_id);
  const handleToggle = async () => {
    if (await toggleSave(reference)) onClose();
  };
  return (
    <MenuEntry
      label={saved ? strings.unsave : strings.save}
      icon={error ? Icons.Warning : Icons.Bookmark}
      description={error && strings[error]}
      critical={!!error}
      disabled={pending}
      onSelect={() => void handleToggle()}
    />
  );
}
