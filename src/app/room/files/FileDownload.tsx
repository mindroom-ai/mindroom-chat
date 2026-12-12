import { useLayoutEffect, useRef, useState } from 'react';
import { Text } from 'folds';
import { saveFile } from '../../native/nativeFileSave';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { DOWNLOAD_TYPE, type RoomFilesApi } from './api';
import { filesText as s } from './strings';
import type { VersionInfo } from './types';
import * as css from './RoomFiles.css';

type DownloadSource = {
  api: RoomFilesApi;
  id: string;
  name: string;
  version: VersionInfo;
  blob?: Blob;
};

export function useFileDownload({ api, id, name, version, blob }: DownloadSource) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  const { version_number, size_bytes } = version;
  useLayoutEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [api, id, version_number]
  );

  const download = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const bytes =
        blob ?? (await api.fetchBytes(id, version_number, size_bytes, controller.signal));
      if (!controller.signal.aborted)
        await saveFile(bytes.slice(0, bytes.size, DOWNLOAD_TYPE), name, DOWNLOAD_TYPE);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  };
  return { busy, failed, download };
}

export function FileDownloadAction({
  busy,
  failed,
  download,
}: ReturnType<typeof useFileDownload>) {
  return (
    <div className={css.row}>
      <Chip type="button" disabled={busy} onClick={() => void download()}>
        {busy ? s.downloading : s.download}
      </Chip>
      {failed && (
        <Text role="alert" size="T300">
          {s.downloadFailed}
        </Text>
      )}
    </div>
  );
}

export function FileDownload(props: DownloadSource) {
  const state = useFileDownload(props);
  return <FileDownloadAction {...state} />;
}
