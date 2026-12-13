import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Input, Text } from 'folds';
import type { RoomFilesApi } from './api';
import { ConfirmButtons, FileDialog } from './controls';
import { FolderPicker } from './FolderPicker';
import type { EntryInfo, RoomFilesError } from './types';
import { isPanelNoticeError, type Mutation, type RoomFilesMutations } from './useRoomFiles';
import * as css from './RoomFiles.css';

export type EntryDialog =
  { kind: 'create' } | { kind: 'rename' | 'move' | 'trash'; entry: EntryInfo };

export const suggestedName = (error: RoomFilesError) =>
  typeof error.extra.suggested_name === 'string' ? error.extra.suggested_name : undefined;

export function ChangeError({ error }: { error?: RoomFilesError }) {
  const { t } = useTranslation();
  if (!error || isPanelNoticeError(error)) return null;
  return (
    <Text role="alert" size="T300">
      {typeof error.detail === 'string' ? error.detail : t('featureUi.roomFiles.failed')}
    </Text>
  );
}

export function NameInput({ name, setName }: { name: string; setName: (name: string) => void }) {
  const { t } = useTranslation();
  return (
    <label className={css.stack}>
      <Text size="L400">{t('featureUi.roomFiles.name')}</Text>
      <Input
        type="text"
        size="300"
        value={name}
        onChange={(event) => setName(event.target.value)}
        required
      />
    </label>
  );
}

export function RoomFilesDialogs({
  dialog,
  api,
  parent,
  revision,
  changes,
  onClose,
}: {
  dialog: EntryDialog;
  api: RoomFilesApi;
  parent: string | null;
  revision: number;
  changes: RoomFilesMutations;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(dialog.kind === 'rename' ? dialog.entry.name : '');
  const [error, setError] = useState<RoomFilesError>();
  const { kind } = dialog;
  const title =
    kind === 'create'
      ? t('featureUi.roomFiles.createFolder')
      : kind === 'rename'
        ? t('featureUi.roomFiles.rename')
        : kind === 'move'
          ? t('featureUi.roomFiles.move')
          : t('featureUi.roomFiles.trashEntry');
  const submit = async (action: Mutation) => {
    const result = await changes.mutate(action);
    if (result.kind === 'failed' && !isPanelNoticeError(result.error)) setError(result.error);
    else onClose();
  };
  return (
    <FileDialog title={title} onClose={onClose}>
      <ChangeError error={error} />
      {kind === 'move' ? (
        <FolderPicker
          api={api}
          revision={revision}
          exclude={dialog.entry.entry_id}
          disabled={changes.disabled}
          choose={(destination) =>
            void submit((signal) =>
              api.changeEntry(
                dialog.entry.entry_id,
                dialog.entry.etag,
                { parent_id: destination },
                signal
              )
            )
          }
        />
      ) : (
        <form
          className={css.stack}
          onSubmit={(event) => {
            event.preventDefault();
            if (changes.disabled) return;
            if (kind === 'trash')
              void submit((signal) =>
                api.trashEntry(dialog.entry.entry_id, dialog.entry.etag, signal)
              );
            else if (kind === 'create')
              void submit((signal) => api.createFolder(name, parent, signal));
            else if (kind === 'rename') {
              const { entry_id, etag } = dialog.entry;
              void submit((signal) => api.changeEntry(entry_id, etag, { name }, signal));
            }
          }}
        >
          {kind === 'trash' ? (
            <Text size="T300">
              {t('featureUi.roomFiles.trashConfirm', { name: dialog.entry.name })}
            </Text>
          ) : (
            <NameInput name={name} setName={setName} />
          )}
          <ConfirmButtons
            label={title}
            disabled={changes.disabled}
            onClose={onClose}
            destructive={kind === 'trash'}
          />
        </form>
      )}
    </FileDialog>
  );
}
