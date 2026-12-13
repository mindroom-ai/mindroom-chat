import { useTranslation } from 'react-i18next';
import { useCallback } from 'react';
import { Icon, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { Breadcrumbs, PageMore } from './controls';
import { FolderIcon } from './RoomFilesIcons';
import type { EntryInfo } from './types';
import { useFolderEntries, useFolderPath } from './useRoomFiles';
import * as css from './RoomFiles.css';

export function FolderPicker({
  api,
  revision,
  exclude,
  disabled,
  choose,
}: {
  api: RoomFilesApi;
  revision: number;
  exclude?: string;
  disabled: boolean;
  choose: (parent: string | null) => void;
}) {
  const { t } = useTranslation();
  const path = useFolderPath();
  const { crumbs, parent, enter, goTo } = path;
  // Never allow entering the excluded folder, so its descendants cannot be selected either.
  const keep = useCallback(
    (item: EntryInfo) => item.kind === 'folder' && item.entry_id !== exclude,
    [exclude]
  );
  const page = useFolderEntries(api, path, revision, keep);

  return (
    <div className={css.stack} aria-label={t('featureUi.roomFiles.destination')}>
      <Breadcrumbs crumbs={crumbs} goTo={goTo} />
      <div className={css.row}>
        <Chip type="button" disabled={disabled} onClick={() => choose(null)}>
          {t('featureUi.roomFiles.chooseRoot')}
        </Chip>
        {parent !== null && (
          <Chip
            type="button"
            disabled={disabled || page.busy || Boolean(page.error)}
            onClick={() => choose(parent)}
          >
            {t('featureUi.roomFiles.chooseFolder')}
          </Chip>
        )}
      </div>
      <ul className={css.list}>
        {page.items.map((folder) => (
          <li key={folder.entry_id}>
            <Chip
              type="button"
              before={<Icon size="100" src={FolderIcon} />}
              onClick={() => enter(folder)}
            >
              {folder.name}
            </Chip>
          </li>
        ))}
      </ul>
      {!page.busy && !page.error && !page.items.length && !page.next && (
        <Text size="T300">{t('featureUi.roomFiles.noFolders')}</Text>
      )}
      <PageMore {...page} />
    </div>
  );
}
