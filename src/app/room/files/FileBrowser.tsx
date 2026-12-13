import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Icon, Icons, Input, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { Breadcrumbs, PageMore } from './controls';
import { FileDownload } from './FileDownload';
import { RoomFilesDialogs, type EntryDialog } from './RoomFilesDialogs';
import { FolderIcon } from './RoomFilesIcons';
import type { EntryInfo, RoomFilesStatus, VersionInfo } from './types';
import { useFolderEntries, type RoomFilesMutations, type useFolderPath } from './useRoomFiles';
import * as css from './RoomFiles.css';

export function FileBrowser({
  api,
  status,
  revision,
  path,
  changes,
  onUploadVersion,
  onPreview,
  onVersions,
}: {
  api: RoomFilesApi;
  status: RoomFilesStatus;
  revision: number;
  path: ReturnType<typeof useFolderPath>;
  changes: RoomFilesMutations;
  onUploadVersion: (entry: EntryInfo) => void;
  onPreview?: (entry: EntryInfo, version: VersionInfo) => void;
  onVersions: (entry: EntryInfo) => void;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<EntryDialog>();
  const canWrite = status.enabled && status.can_write;
  useEffect(() => {
    if (!canWrite) setDialog(undefined);
  }, [canWrite]);
  const page = useFolderEntries(api, path, revision);
  const needle = filter.trim().toLocaleLowerCase();
  const shown = page.items.filter((item) => item.name.toLocaleLowerCase().includes(needle));

  return (
    <>
      <Breadcrumbs crumbs={path.crumbs} goTo={path.goTo} />
      <Input
        type="search"
        size="300"
        aria-label={t('featureUi.roomFiles.filter')}
        placeholder={t('featureUi.roomFiles.filter')}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {canWrite && (
        <div className={css.row}>
          <Chip
            type="button"
            disabled={changes.disabled}
            onClick={() => setDialog({ kind: 'create' })}
          >
            {t('featureUi.roomFiles.createFolder')}
          </Chip>
        </div>
      )}
      {!page.busy && !page.error && !shown.length && (
        <Text size="T300">
          {needle ? t('featureUi.roomFiles.emptyFilter') : t('featureUi.roomFiles.emptyFolder')}
        </Text>
      )}
      <ul className={css.list}>
        {shown.map((entry) => {
          const version = entry.current_version;
          return (
            <li key={entry.entry_id} className={css.card}>
              <div className={css.row}>
                {entry.kind === 'folder' ? (
                  <Chip
                    type="button"
                    before={<Icon size="100" src={FolderIcon} />}
                    onClick={() => path.enter(entry)}
                  >
                    {entry.name}
                  </Chip>
                ) : (
                  <>
                    <Icon size="100" src={Icons.File} />
                    <Text size="T400">{entry.name}</Text>
                  </>
                )}
              </div>
              <div className={css.row}>
                {version && (
                  <>
                    {onPreview && (
                      <Chip type="button" onClick={() => onPreview(entry, version)}>
                        {t('featureUi.roomFiles.preview')}
                      </Chip>
                    )}
                    <FileDownload id={entry.entry_id} name={entry.name} version={version} />
                    <Chip type="button" onClick={() => onVersions(entry)}>
                      {t('featureUi.roomFiles.versions')}
                    </Chip>
                  </>
                )}
                {canWrite && (
                  <>
                    <Chip
                      type="button"
                      disabled={changes.disabled}
                      onClick={() => setDialog({ kind: 'rename', entry })}
                    >
                      {t('featureUi.roomFiles.rename')}
                    </Chip>
                    <Chip
                      type="button"
                      disabled={changes.disabled}
                      onClick={() => setDialog({ kind: 'move', entry })}
                    >
                      {t('featureUi.roomFiles.move')}
                    </Chip>
                    {version && status.quota && (
                      <Chip
                        type="button"
                        disabled={changes.disabled}
                        onClick={() => onUploadVersion(entry)}
                      >
                        {t('featureUi.roomFiles.uploadVersion')}
                      </Chip>
                    )}
                    <Chip
                      type="button"
                      disabled={changes.disabled}
                      onClick={() => setDialog({ kind: 'trash', entry })}
                    >
                      {t('featureUi.roomFiles.trashEntry')}
                    </Chip>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <PageMore {...page} />
      {canWrite && dialog && (
        <RoomFilesDialogs
          dialog={dialog}
          api={api}
          parent={path.parent}
          revision={revision}
          changes={changes}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}
