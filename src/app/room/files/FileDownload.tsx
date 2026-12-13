import { useTranslation } from 'react-i18next';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Text } from 'folds';
import { saveFile } from '../../native/nativeFileSave';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { DOWNLOAD_TYPE, type RoomFilesApi } from './api';
import type { VersionInfo } from './types';
import * as css from './RoomFiles.css';

type DownloadSource = {
  id: string;
  name: string;
  version: VersionInfo;
  blob?: Blob;
};

const downloadKey = ({ id, version }: DownloadSource) =>
  JSON.stringify([id, version.version_number]);

function useFileDownloads(api: RoomFilesApi) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<{ key: string; name: string }>();
  const active = useRef(new Map<string, AbortController>());
  useLayoutEffect(
    () => () => {
      active.current.forEach((controller) => controller.abort());
      active.current.clear();
    },
    [api]
  );

  const start = async (source: DownloadSource) => {
    const { id, name, version, blob } = source;
    const key = downloadKey(source);
    if (active.current.has(key)) return;
    const controller = new AbortController();
    active.current.set(key, controller);
    setBusy(new Set(active.current.keys()));
    setFailure(undefined);
    try {
      const bytes =
        blob ??
        (await api.fetchBytes(id, version.version_number, version.size_bytes, controller.signal));
      if (!controller.signal.aborted)
        await saveFile(bytes.slice(0, bytes.size, DOWNLOAD_TYPE), name, DOWNLOAD_TYPE);
    } catch {
      if (!controller.signal.aborted) setFailure({ key, name });
    } finally {
      if (active.current.get(key) === controller) {
        active.current.delete(key);
        setBusy(new Set(active.current.keys()));
      }
    }
  };
  return { busy, failure, start, dismissFailure: () => setFailure(undefined) };
}

type FileDownloads = ReturnType<typeof useFileDownloads>;
const FileDownloadsContext = createContext<FileDownloads | undefined>(undefined);

/** List rows can disappear during refresh. Their transfers belong to the panel's access scope. */
export function FileDownloadsProvider({
  api,
  children,
}: {
  api: RoomFilesApi;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const downloads = useFileDownloads(api);
  return (
    <FileDownloadsContext value={downloads}>
      {downloads.failure && (
        <div role="alert" className={`${css.row} ${css.notice}`}>
          <Text size="T300">
            {t('featureUi.roomFiles.downloadNamedFailed', { name: downloads.failure.name })}
          </Text>
          <Chip type="button" onClick={downloads.dismissFailure}>
            {t('featureUi.roomFiles.dismiss')}
          </Chip>
        </div>
      )}
      {children}
    </FileDownloadsContext>
  );
}

// A preview still owns its download so changing the preview version aborts the old request.
export function useFileDownload({ api, ...source }: DownloadSource & { api: RoomFilesApi }) {
  const { busy, failure, start } = useFileDownloads(api);
  const key = downloadKey(source);
  return { busy: busy.has(key), failed: failure?.key === key, download: () => start(source) };
}

export function FileDownloadAction({
  busy,
  failed,
  download,
}: {
  busy: boolean;
  failed?: boolean;
  download: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <div className={css.row}>
      <Chip type="button" disabled={busy} onClick={() => void download()}>
        {busy ? t('featureUi.roomFiles.downloading') : t('featureUi.roomFiles.download')}
      </Chip>
      {failed && (
        <Text role="alert" size="T300">
          {t('featureUi.roomFiles.downloadFailed')}
        </Text>
      )}
    </div>
  );
}

export function FileDownload(props: DownloadSource) {
  const downloads = useContext(FileDownloadsContext);
  if (!downloads) throw new Error('FileDownload requires a FileDownloadsProvider');
  return (
    <FileDownloadAction
      busy={downloads.busy.has(downloadKey(props))}
      download={() => downloads.start(props)}
    />
  );
}
