import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { bytesToSize } from '../../lib/common';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { PageScroll } from '../../ui/page/PageScroll';
import { PanelHeaderControls } from '../../ui/panels/PanelFrame';
import { usePanelPresence } from '../../ui/panels/panelPresence';
import { Header, Panel } from '../../ui/panels/SidePanel.css';
import type { RoomFilesApi } from './api';
import { FileTabs } from './controls';
import { FileBrowser } from './FileBrowser';
import { FileDownloadsProvider } from './FileDownload';
import { FileUploader } from './FileUploader';
import { RoomFilePreview } from './RoomFilePreview';
import { filesText as s } from './strings';
import { TrashView } from './TrashView';
import type { EntryInfo, RoomFilesStatus, VersionInfo } from './types';
import { useFolderPath, useRoomFiles, useRoomFilesMutations } from './useRoomFiles';
import { VersionsView } from './VersionsView';
import * as css from './RoomFiles.css';

export function RoomFilesPanel({ room, onClose }: { room: Room; onClose: () => void }) {
  const panelRef = useRef<HTMLElement>(null);
  const exited = usePanelPresence()?.phase === 'exit';
  return (
    <section className={`${Panel} ${css.panel}`} aria-label={s.title} ref={panelRef}>
      <header className={Header}>
        <Text as="h2" size="H4">
          {s.title}
        </Text>
        <PanelHeaderControls onClose={onClose} closeLabel={s.close} />
      </header>
      {/* The frame hides folded content without interrupting navigation or writes. */}
      {!exited && <RoomFilesAccess room={room} panelRef={panelRef} />}
    </section>
  );
}

function RoomFilesAccess({
  room,
  panelRef,
}: {
  room: Room;
  panelRef: RefObject<HTMLElement | null>;
}) {
  const mx = useMatrixClient();
  const { api, state, refresh, revision } = useRoomFiles(mx, room);
  if (state.kind === 'ready' && api) {
    return (
      <FileDownloadsProvider
        key={JSON.stringify([
          room.roomId,
          mx.getUserId(),
          api.origin,
          state.status.can_write,
          state.status.can_moderate,
        ])}
        api={api}
      >
        <RoomFilesContents
          api={api}
          status={state.status}
          room={room}
          panelRef={panelRef}
          refresh={refresh}
          revision={revision}
        />
      </FileDownloadsProvider>
    );
  }
  return (
    <PageScroll contentClassName={css.body}>
      {state.kind === 'error' ? (
        <div className={css.row}>
          <Text role="alert" size="T300">
            {s.statusError}
          </Text>
          <Chip type="button" onClick={refresh}>
            {s.retry}
          </Chip>
        </div>
      ) : (
        <Text role="status" size="T300">
          {state.kind === 'encrypted'
            ? s.encrypted
            : state.kind === 'unavailable'
              ? s.unavailable
              : s.loading}
        </Text>
      )}
    </PageScroll>
  );
}

type SubView =
  | { kind: 'versions'; entry: EntryInfo }
  | { kind: 'preview'; entry: EntryInfo; version: VersionInfo; fromVersions: boolean };
const TABS = [s.files, s.trash] as const;

function RoomFilesContents({
  room,
  api,
  status,
  panelRef,
  refresh,
  revision,
}: {
  room: Room;
  api: RoomFilesApi;
  status: RoomFilesStatus;
  panelRef: RefObject<HTMLElement | null>;
  refresh: () => void;
  revision: number;
}) {
  const tabId = useId();
  const [tab, setTab] = useState<(typeof TABS)[number]>(s.files);
  const [view, setView] = useState<SubView>();
  const pickVersion = useRef<((entry: EntryInfo) => void) | null>(null);
  const path = useFolderPath();
  const changes = useRoomFilesMutations(api, refresh);
  const { finishReload } = changes;
  useEffect(finishReload, [finishReload, revision]);
  const { quota } = status;
  const preview = view?.kind === 'preview' && quota;

  return (
    <>
      <div className={css.strip}>
        <FileTabs
          id={tabId}
          label={s.title}
          choices={TABS}
          value={tab}
          setValue={(value) => {
            setView(undefined);
            setTab(value);
          }}
        />
      </div>
      {quota && (
        <div className={css.quota}>
          <Text size="L400">
            {s.quota(bytesToSize(quota.used_bytes), bytesToSize(quota.max_room_bytes))}
          </Text>
          <progress
            className={css.progress}
            value={quota.used_bytes}
            max={quota.max_room_bytes}
            aria-label={s.quota(bytesToSize(quota.used_bytes), bytesToSize(quota.max_room_bytes))}
          />
        </div>
      )}
      {changes.notice && (
        <div role="alert" className={`${css.row} ${css.notice}`}>
          <Text size="T300">{changes.notice === 'stale' ? s.stale : s.uncertain}</Text>
          {changes.notice === 'stale' ? (
            <Chip type="button" onClick={changes.reload}>
              {s.reload}
            </Chip>
          ) : (
            <Chip type="button" onClick={changes.dismissNotice}>
              {s.dismiss}
            </Chip>
          )}
        </div>
      )}
      {status.enabled && status.can_write && (
        <FileUploader
          api={api}
          changes={changes}
          target={{ parent: path.parent }}
          enabled={quota !== null}
          browsing={tab === s.files && !view}
          maxBytes={quota?.max_file_bytes ?? 0}
          panelRef={panelRef}
          versionPicker={pickVersion}
        />
      )}
      <div
        className={css.content}
        role="tabpanel"
        id={`${tabId}-panel`}
        aria-labelledby={`${tabId}-${TABS.indexOf(tab)}`}
      >
        {preview ? (
          <RoomFilePreview
            roomId={room.roomId}
            api={api}
            entry={view.entry}
            version={view.version}
            quota={quota}
            onBack={() =>
              setView(view.fromVersions ? { kind: 'versions', entry: view.entry } : undefined)
            }
          />
        ) : (
          <PageScroll contentClassName={css.body}>
            {tab === s.trash ? (
              <TrashView
                api={api}
                room={room}
                status={status}
                revision={revision}
                changes={changes}
              />
            ) : view?.kind === 'versions' ? (
              <VersionsView
                api={api}
                room={room}
                entry={view.entry}
                canWrite={status.can_write}
                revision={revision}
                changes={changes}
                onBack={() => setView(undefined)}
                onPreview={(entry, version) =>
                  setView({ kind: 'preview', entry, version, fromVersions: true })
                }
              />
            ) : (
              <FileBrowser
                api={api}
                status={status}
                revision={revision}
                path={path}
                changes={changes}
                onUploadVersion={(entry) => pickVersion.current?.(entry)}
                onVersions={(entry) => setView({ kind: 'versions', entry })}
                onPreview={(entry, version) =>
                  setView({ kind: 'preview', entry, version, fromVersions: false })
                }
              />
            )}
          </PageScroll>
        )}
      </div>
    </>
  );
}
