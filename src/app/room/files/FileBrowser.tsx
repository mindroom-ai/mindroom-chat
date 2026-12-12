import { useCallback, useEffect, useState } from 'react';
import { Icon, Icons, Input, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { Breadcrumbs, PageMore } from './controls';
import { FileDownload } from './FileDownload';
import { RoomFilesDialogs, type EntryDialog } from './RoomFilesDialogs';
import { FolderIcon } from './RoomFilesIcons';
import { filesText as s } from './strings';
import { RoomFilesError, type EntryInfo, type RoomFilesStatus, type VersionInfo } from './types';
import { useCursorPage } from './useCursorPage';
import type { RoomFilesMutations, useFolderPath } from './useRoomFiles';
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
  onPreview: (entry: EntryInfo, version: VersionInfo) => void;
  onVersions: (entry: EntryInfo) => void;
}) {
  const { parent, goTo } = path;
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<EntryDialog>();
  const canWrite = status.enabled && status.can_write;
  const load = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const { entries, next_cursor } = await api.entries(parent, cursor, signal);
      return { items: entries, next: next_cursor };
    },
    [api, parent]
  );
  const page = useCursorPage(load, revision);
  const needle = filter.trim().toLocaleLowerCase();
  const shown = page.items.filter((item) => item.name.toLocaleLowerCase().includes(needle));
  useEffect(() => {
    if (parent !== null && page.error instanceof RoomFilesError && page.error.status === 404)
      goTo(0);
  }, [page.error, parent, goTo]);

  return (
    <>
      <Breadcrumbs crumbs={path.crumbs} goTo={path.goTo} />
      <Input
        type="search"
        size="300"
        aria-label={s.filter}
        placeholder={s.filter}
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
            {s.createFolder}
          </Chip>
        </div>
      )}
      {!page.busy && !page.error && !shown.length && (
        <Text size="T300">{needle ? s.emptyFilter : s.emptyFolder}</Text>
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
                    <Chip type="button" onClick={() => onPreview(entry, version)}>
                      {s.preview}
                    </Chip>
                    <FileDownload
                      key={version.version_number}
                      api={api}
                      id={entry.entry_id}
                      name={entry.name}
                      version={version}
                    />
                    <Chip type="button" onClick={() => onVersions(entry)}>
                      {s.versions}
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
                      {s.rename}
                    </Chip>
                    <Chip
                      type="button"
                      disabled={changes.disabled}
                      onClick={() => setDialog({ kind: 'move', entry })}
                    >
                      {s.move}
                    </Chip>
                    {version && status.quota && (
                      <Chip
                        type="button"
                        disabled={changes.disabled}
                        onClick={() => onUploadVersion(entry)}
                      >
                        {s.uploadVersion}
                      </Chip>
                    )}
                    <Chip
                      type="button"
                      disabled={changes.disabled}
                      onClick={() => setDialog({ kind: 'trash', entry })}
                    >
                      {s.trashEntry}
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
          parent={parent}
          revision={revision}
          changes={changes}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}
