import { useCallback, useEffect, useState } from 'react';
import { Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { bytesToSize } from '../../lib/common';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { PageMore } from './controls';
import { FileDownload } from './FileDownload';
import { ChangeError } from './RoomFilesDialogs';
import { filesText as s } from './strings';
import type { EntryInfo, RoomFilesError, VersionInfo } from './types';
import { useCursorPage } from './useCursorPage';
import type { RoomFilesMutations } from './useRoomFiles';
import * as css from './RoomFiles.css';

export function VersionsView({
  api,
  room,
  entry,
  canWrite,
  revision,
  changes,
  onBack,
  onPreview,
}: {
  api: RoomFilesApi;
  room: Room;
  entry: EntryInfo;
  canWrite: boolean;
  revision: number;
  changes: RoomFilesMutations;
  onBack: () => void;
  onPreview: (entry: EntryInfo, version: VersionInfo) => void;
}) {
  const { entry_id: id } = entry;
  const [metadata, setMetadata] = useState<{ revision: number; entry: EntryInfo }>();
  const [metadataError, setMetadataError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<RoomFilesError>();
  const current = metadata?.revision === revision ? metadata.entry : undefined;
  const load = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const { versions, next_cursor } = await api.versions(id, cursor, signal);
      return { items: versions, next: next_cursor };
    },
    [api, id]
  );
  const page = useCursorPage(load, revision);
  useEffect(() => {
    const controller = new AbortController();
    setMetadataError(false);
    void api.getEntry(id, controller.signal).then(
      (info) => {
        if (!controller.signal.aborted) setMetadata({ revision, entry: info });
      },
      () => {
        if (!controller.signal.aborted) setMetadataError(true);
      }
    );
    return () => controller.abort();
  }, [api, id, revision, retry]);

  const restore = async (number: number) => {
    if (!current || !canWrite || number === current.current_version?.version_number) return;
    setError(undefined);
    const result = await changes.mutate((signal) =>
      api.restoreVersion(id, number, current.etag, signal)
    );
    if (result.kind === 'failed') setError(result.error);
  };

  const name = current?.name ?? entry.name;
  return (
    <>
      <div className={css.row}>
        <Chip type="button" onClick={onBack}>
          {s.back}
        </Chip>
        <Text as="h3" size="H4">
          {s.versionsOf(name)}
        </Text>
      </div>
      <ChangeError error={error} />
      {metadataError && (
        <div className={css.row}>
          <Text role="alert" size="T300">
            {s.loadError}
          </Text>
          <Chip type="button" onClick={() => setRetry((value) => value + 1)}>
            {s.retry}
          </Chip>
        </div>
      )}
      <ul className={css.list}>
        {page.items.map((version) => {
          const number = version.version_number;
          const isCurrent = number === (current ?? entry).current_version?.version_number;
          return (
            <li key={number} className={css.card}>
              <Text as="h4" size="H5">
                {s.version(number)}
                {isCurrent ? ` · ${s.current}` : ''}
              </Text>
              <Text size="T300">
                {new Date(version.created_at).toLocaleString()} ·{' '}
                {room.getMember(version.actor_id)?.name ?? version.actor_id} ·{' '}
                {bytesToSize(version.size_bytes)} · {version.mime_type}
              </Text>
              {version.restored_from_version !== null && (
                <Text size="L400">{s.restoredFrom(version.restored_from_version)}</Text>
              )}
              <div className={css.row}>
                <Chip type="button" onClick={() => onPreview(current ?? entry, version)}>
                  {s.preview}
                </Chip>
                <FileDownload api={api} id={id} name={name} version={version} />
                {canWrite && !isCurrent && (
                  <Chip
                    type="button"
                    disabled={changes.disabled || !current}
                    onClick={() => void restore(number)}
                  >
                    {s.restoreVersion}
                  </Chip>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <PageMore {...page} />
    </>
  );
}
