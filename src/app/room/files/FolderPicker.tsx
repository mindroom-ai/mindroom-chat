import { useCallback, useEffect } from 'react';
import { Icon, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { Breadcrumbs, PageMore } from './controls';
import { FolderIcon } from './RoomFilesIcons';
import { filesText as s } from './strings';
import { RoomFilesError } from './types';
import { useCursorPage } from './useCursorPage';
import { useFolderPath } from './useRoomFiles';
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
  const { crumbs, parent, enter, goTo } = useFolderPath();
  const load = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const { entries, next_cursor } = await api.entries(parent, cursor, signal);
      // Never allow entering the excluded folder, so its descendants cannot be selected either.
      return {
        items: entries.filter((item) => item.kind === 'folder' && item.entry_id !== exclude),
        next: next_cursor,
      };
    },
    [api, parent, exclude]
  );
  const page = useCursorPage(load, revision);
  useEffect(() => {
    if (parent !== null && page.error instanceof RoomFilesError && page.error.status === 404)
      goTo(0);
  }, [parent, page.error, goTo]);

  return (
    <div className={css.stack} aria-label={s.destination}>
      <Breadcrumbs crumbs={crumbs} goTo={goTo} />
      <div className={css.row}>
        <Chip type="button" disabled={disabled} onClick={() => choose(null)}>
          {s.chooseRoot}
        </Chip>
        {parent !== null && (
          <Chip
            type="button"
            disabled={disabled || page.busy || Boolean(page.error)}
            onClick={() => choose(parent)}
          >
            {s.chooseFolder}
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
        <Text size="T300">{s.noFolders}</Text>
      )}
      <PageMore {...page} />
    </div>
  );
}
