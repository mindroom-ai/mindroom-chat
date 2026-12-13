import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useState } from 'react';
import type { Room } from 'matrix-js-sdk';
import { Button, Icon, Icons, Text } from 'folds';
import { bytesToSize } from '../../lib/common';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { ConfirmButtons, FileDialog, PageMore } from './controls';
import { FolderPicker } from './FolderPicker';
import { ChangeError, NameInput, suggestedName } from './RoomFilesDialogs';
import { FolderIcon } from './RoomFilesIcons';
import type { RoomFilesError, RoomFilesStatus, TrashedEntryInfo } from './types';
import { useCursorPage } from './useCursorPage';
import { isPanelNoticeError, type RoomFilesMutations } from './useRoomFiles';
import * as css from './RoomFiles.css';

type TrashProps = {
  api: RoomFilesApi;
  room: Room;
  status: RoomFilesStatus;
  revision: number;
  changes: RoomFilesMutations;
};
type RestoreOptions = Parameters<RoomFilesApi['restoreTrash']>[2];
type Recovery = { kind: 'conflict' | 'parent'; options: RestoreOptions; suggested?: string };

export function TrashView(props: TrashProps) {
  const { t } = useTranslation();
  const { api, revision, status } = props;
  const [error, setError] = useState<{ entryId: string; error: RoomFilesError }>();
  const load = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const { entries, next_cursor } = await api.trash(cursor, signal);
      return { items: entries, next: next_cursor };
    },
    [api]
  );
  const page = useCursorPage(load, revision);
  const rowMounted =
    error !== undefined && page.items.some((item) => item.entry_id === error.entryId);
  return (
    <>
      <Text size="T300">
        {t('featureUi.roomFiles.retention', { count: status.trash_retention_days })}
      </Text>
      {!page.busy && !page.error && !page.items.length && (
        <Text size="T300">{t('featureUi.roomFiles.emptyTrash')}</Text>
      )}
      {error && !rowMounted && <ChangeError error={error.error} />}
      <ul className={css.list}>
        {page.items.map((entry) => (
          <TrashRow
            key={entry.entry_id}
            entry={entry}
            rowError={error?.entryId === entry.entry_id ? error.error : undefined}
            setError={(failure) =>
              setError(failure ? { entryId: entry.entry_id, error: failure } : undefined)
            }
            {...props}
          />
        ))}
      </ul>
      <PageMore {...page} />
    </>
  );
}

function TrashRow({
  entry,
  api,
  room,
  status,
  revision,
  changes,
  rowError,
  setError,
}: TrashProps & {
  entry: TrashedEntryInfo;
  rowError: RoomFilesError | undefined;
  setError: (error: RoomFilesError | undefined) => void;
}) {
  const { t } = useTranslation();
  const [recovery, setRecovery] = useState<Recovery>();
  const [purge, setPurge] = useState(false);
  const canRestore = status.enabled && status.can_write;
  const canPurge = status.enabled && entry.can_purge;
  useEffect(() => {
    if (!canRestore) setRecovery(undefined);
  }, [canRestore]);
  useEffect(() => {
    if (!canPurge) setPurge(false);
  }, [canPurge]);
  const size = t('featureUi.roomFiles.trashSize', {
    count: entry.item_count,
    size: bytesToSize(entry.total_bytes),
  });
  const actor = room.getMember(entry.trashed_by)?.name ?? entry.trashed_by;
  const initialName = recovery?.suggested ?? recovery?.options.name ?? entry.name;

  const restore = async (options: RestoreOptions) => {
    if (!canRestore) return;
    setError(undefined);
    const result = await changes.mutate((signal) =>
      api.restoreTrash(entry.entry_id, entry.etag, options, signal)
    );
    if (result.kind === 'failed') {
      const { error: failure } = result;
      if (failure.status === 409 && failure.code === 'name_conflict') {
        setRecovery({ kind: 'conflict', options, suggested: suggestedName(failure) });
      } else if (
        failure.code === 'restore_parent_missing' ||
        failure.code === 'invalid_move' ||
        (failure.code === 'invalid_path' && options.name === undefined)
      ) {
        setRecovery({ kind: 'parent', options });
      } else {
        setRecovery(undefined);
        if (!isPanelNoticeError(failure)) setError(failure);
      }
    } else setRecovery(undefined);
  };
  const permanentlyDelete = async () => {
    if (!canPurge) return;
    setError(undefined);
    const result = await changes.mutate((signal) => api.purge(entry.entry_id, entry.etag, signal));
    if (result.kind === 'failed' && !isPanelNoticeError(result.error)) setError(result.error);
    setPurge(false);
  };

  return (
    <li className={css.card}>
      <div className={css.row}>
        <Icon size="100" src={entry.kind === 'folder' ? FolderIcon : Icons.File} />
        <Text as="h3" size="H5">
          {entry.name}
        </Text>
      </div>
      <Text size="T300">
        {entry.original_path} · {size}
      </Text>
      <Text size="T300">
        {t('featureUi.roomFiles.trashedBy', {
          actor,
          time: new Date(entry.trashed_at).toLocaleString(),
        })}
      </Text>
      <Text size="T300">
        {t('featureUi.roomFiles.expires', { time: new Date(entry.expires_at).toLocaleString() })}
      </Text>
      <div className={css.row}>
        {canRestore && (
          <Chip type="button" disabled={changes.disabled} onClick={() => void restore({})}>
            {t('featureUi.roomFiles.restore')}
          </Chip>
        )}
        {canPurge && (
          <Chip
            type="button"
            variant="Critical"
            disabled={changes.disabled}
            onClick={() => setPurge(true)}
          >
            {t('featureUi.roomFiles.purge')}
          </Chip>
        )}
      </div>
      <ChangeError error={rowError} />
      {canRestore && recovery?.kind === 'conflict' && (
        <RestoreConflict
          key={initialName}
          recovery={recovery}
          initialName={initialName}
          onClose={() => setRecovery(undefined)}
          restore={(options) => void restore(options)}
          disabled={changes.disabled}
        />
      )}
      {canRestore && recovery?.kind === 'parent' && (
        <FileDialog title={t('featureUi.roomFiles.restore')} onClose={() => setRecovery(undefined)}>
          <Text size="T300">{t('featureUi.roomFiles.restoreDestination')}</Text>
          <FolderPicker
            api={api}
            revision={revision}
            disabled={changes.disabled}
            choose={(parent_id) => void restore({ ...recovery.options, parent_id })}
          />
        </FileDialog>
      )}
      {canPurge && purge && (
        <FileDialog title={t('featureUi.roomFiles.purge')} onClose={() => setPurge(false)}>
          <Text size="T300">
            {entry.original_path} · {size}
          </Text>
          <Text size="T300">{t('featureUi.roomFiles.purgeWarning')}</Text>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!changes.disabled) void permanentlyDelete();
            }}
          >
            <ConfirmButtons
              label={t('featureUi.roomFiles.purge')}
              disabled={changes.disabled}
              destructive
              onClose={() => setPurge(false)}
            />
          </form>
        </FileDialog>
      )}
    </li>
  );
}

function RestoreConflict({
  recovery,
  initialName,
  onClose,
  restore,
  disabled,
}: {
  recovery: Recovery;
  initialName: string;
  onClose: () => void;
  restore: (options: RestoreOptions) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  return (
    <FileDialog title={t('featureUi.roomFiles.restore')} onClose={onClose}>
      <Text size="T300">{t('featureUi.roomFiles.restoreConflict')}</Text>
      {recovery.suggested && (
        <Text size="T300">{t('featureUi.roomFiles.suggested', { name: recovery.suggested })}</Text>
      )}
      <Button
        type="button"
        variant="Secondary"
        disabled={disabled}
        onClick={() => restore({ ...recovery.options, name: undefined, on_conflict: 'rename' })}
      >
        {t('featureUi.roomFiles.restoreRename')}
      </Button>
      <form
        className={css.stack}
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) restore({ ...recovery.options, name, on_conflict: undefined });
        }}
      >
        <NameInput name={name} setName={setName} />
        <ConfirmButtons
          label={t('featureUi.roomFiles.restoreCustom')}
          disabled={disabled}
          onClose={onClose}
        />
      </form>
    </FileDialog>
  );
}
