import { useTranslation } from 'react-i18next';
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Button, Icon, Text } from 'folds';
import { bytesToSize } from '../../lib/common';
import { useFileDropZone } from '../../lib/hooks/useFileDrop';
import { useFilePicker } from '../../lib/hooks/useFilePicker';
import { useAlive } from '../../lib/hooks/useAlive';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { Chip } from '../../ui/glass/GlassPrimitives';
import type { RoomFilesApi } from './api';
import { ConfirmButtons, FileDialog } from './controls';
import { ChangeError, NameInput, suggestedName } from './RoomFilesDialogs';
import { UploadIcon } from './RoomFilesIcons';
import { RoomFilesError, type EntryInfo } from './types';
import { isPanelNoticeError, roomFilesAccessDenial, type RoomFilesMutations } from './useRoomFiles';
import * as css from './RoomFiles.css';

type Upload = { file: File; parent: string | null; name: string; entry?: EntryInfo };
type Conflict = {
  id: number;
  upload: Upload;
  error: RoomFilesError;
  replaceDisabled?: boolean;
  attemptError?: RoomFilesError;
};

type UploadNotice =
  | { kind: 'tooLarge'; name: string; max: string }
  | { kind: 'uploadsSkipped'; count: number }
  | { kind: 'dropBlocked' };

export function FileUploader({
  api,
  changes,
  parent,
  enabled,
  browsing,
  maxBytes,
  panelRef,
  versionPicker,
}: {
  api: RoomFilesApi;
  changes: RoomFilesMutations;
  parent: string | null;
  enabled: boolean;
  browsing: boolean;
  maxBytes: number;
  panelRef: RefObject<HTMLElement | null>;
  versionPicker: RefObject<((entry: EntryInfo) => void) | null>;
}) {
  const { t } = useTranslation();
  const [active, setActive] = useState<{ file: File; controller: AbortController }>();
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [messages, setMessages] = useState<UploadNotice[]>([]);
  const [error, setError] = useState<RoomFilesError>();
  const [working, setWorking] = useState(false);
  const alive = useAlive();
  const batch = useRef<AbortController | null>(null);
  const nextConflictId = useRef(0);
  const latest = useLatestRef({ api, changes, parent, enabled, browsing, maxBytes });

  useLayoutEffect(() => () => batch.current?.abort(), []);

  const run = useCallback(
    async (uploads: Upload[], retry?: { conflict: Conflict; replace: boolean }) => {
      const { changes: currentChanges } = latest.current;
      if (!alive() || batch.current || !latest.current.enabled || currentChanges.disabled) return;
      const replace = retry?.replace === true;
      const controller = new AbortController();
      batch.current = controller;
      setWorking(true);
      setError(undefined);
      setMessages([]);
      try {
        for (const [index, upload] of uploads.entries()) {
          const { file, name, parent: destination, entry } = upload;
          const { api: currentApi, maxBytes: limit } = latest.current;
          if (controller.signal.aborted || !latest.current.enabled) break;
          if (file.size > limit) {
            setMessages((items) => [
              ...items,
              { kind: 'tooLarge', name: file.name, max: bytesToSize(limit) },
            ]);
            continue;
          }
          const single = new AbortController();
          const abort = () => single.abort();
          controller.signal.addEventListener('abort', abort, { once: true });
          setActive({ file, controller: single });
          const result = await latest.current.changes.mutate(async (signal) => {
            const folderPath =
              replace && destination !== null
                ? (await currentApi.getEntry(destination, signal)).path
                : '';
            const existing = replace
              ? await currentApi.resolve([folderPath, name].filter(Boolean).join('/'), signal)
              : entry;
            if (existing) {
              // IDs, not paths, own upload destinations. Resolve is only for an explicit replace.
              if (existing.kind !== 'file' || (replace && existing.parent_id !== destination)) {
                throw new RoomFilesError(409, 'not_a_file');
              }
              await currentApi.uploadVersion(existing.entry_id, existing.etag, file, signal);
            } else await currentApi.upload(file, name, destination, signal);
          }, single);
          controller.signal.removeEventListener('abort', abort);
          if (controller.signal.aborted) return;
          setActive(undefined);
          if (retry && (result.kind === 'done' || result.kind === 'uncertain')) {
            setConflicts((items) => items.filter((item) => item !== retry.conflict));
          }
          if (result.kind === 'uncertain') {
            const skipped = uploads.length - index - 1;
            if (skipped > 0)
              setMessages((items) => [...items, { kind: 'uploadsSkipped', count: skipped }]);
            break;
          }
          if (result.kind === 'failed') {
            if (result.error.code === 'write_forbidden') setConflicts([]);
            if (isPanelNoticeError(result.error) || roomFilesAccessDenial(result.error)) break;
            if (
              result.error.status === 409 &&
              result.error.code === 'name_conflict' &&
              !entry &&
              !replace
            ) {
              const next = {
                id: retry?.conflict.id ?? nextConflictId.current++,
                upload,
                error: result.error,
              };
              setConflicts((items) =>
                retry
                  ? items.map((item) =>
                      item === retry.conflict
                        ? {
                            ...next,
                            replaceDisabled: item.upload.name === name && item.replaceDisabled,
                          }
                        : item
                    )
                  : [...items, next]
              );
            } else if (retry) {
              const cannotReplace = replace && result.error.code === 'not_a_file';
              setConflicts((items) =>
                items.map((item) =>
                  item === retry.conflict
                    ? {
                        ...item,
                        replaceDisabled: item.replaceDisabled || cannotReplace,
                        attemptError: cannotReplace ? undefined : result.error,
                      }
                    : item
                )
              );
            } else setError(result.error);
          }
        }
      } finally {
        if (batch.current === controller) batch.current = null;
        if (!controller.signal.aborted) setWorking(false);
      }
    },
    [latest, alive]
  );

  const select = useCallback(
    (files: File[]) => {
      if (!latest.current.browsing) return;
      const { changes: currentChanges, parent: destination } = latest.current;
      if (batch.current || currentChanges.disabled) {
        setMessages((items) =>
          items.some(({ kind }) => kind === 'dropBlocked')
            ? items
            : [...items, { kind: 'dropBlocked' }]
        );
        return;
      }
      void run(files.map((file) => ({ file, parent: destination, name: file.name })));
    },
    [latest, run]
  );
  const versionTarget = useRef<EntryInfo | null>(null);
  const pickVersion = useFilePicker(
    useCallback(
      (file: File) => {
        const entry = versionTarget.current;
        if (entry && latest.current.browsing)
          void run([{ file, entry, parent: latest.current.parent, name: entry.name }]);
      },
      [run, latest]
    )
  );
  useLayoutEffect(() => {
    versionPicker.current = (entry) => {
      if (!latest.current.enabled || latest.current.changes.disabled || batch.current) return;
      versionTarget.current = entry;
      pickVersion();
    };
    return () => {
      versionPicker.current = null;
    };
  }, [latest, pickVersion, versionPicker]);
  const pick = useFilePicker(select, true);
  const conflict = conflicts[0];
  const dismiss = () => setConflicts((items) => items.slice(1));

  return (
    <div className={css.uploads}>
      {browsing && enabled && (
        <DropTarget panelRef={panelRef} select={select} accepting={!working && !changes.disabled} />
      )}
      {browsing && (
        <Chip
          type="button"
          disabled={!enabled || changes.disabled || working}
          before={<Icon size="100" src={UploadIcon} />}
          onClick={pick}
        >
          {t('featureUi.roomFiles.upload')}
        </Chip>
      )}
      {active && (
        <div className={css.row}>
          <Text role="status" size="T300">
            {t('featureUi.roomFiles.uploading', { name: active.file.name })}
          </Text>
          <Chip
            type="button"
            aria-label={t('featureUi.roomFiles.cancelUpload', { name: active.file.name })}
            onClick={() => active.controller.abort()}
          >
            {t('featureUi.roomFiles.cancel')}
          </Chip>
        </div>
      )}
      {messages.length > 0 && (
        <Text role="alert" size="T300">
          {messages
            .map((message) => t(`featureUi.roomFiles.${message.kind}`, { ...message }))
            .join(' ')}
        </Text>
      )}
      <ChangeError error={error} />
      {conflict && !working && !changes.disabled && (
        <UploadConflict
          key={conflict.id}
          conflict={conflict}
          onClose={dismiss}
          onChoose={(name, replace) =>
            void run([{ ...conflict.upload, name }], { conflict, replace })
          }
        />
      )}
    </div>
  );
}

function DropTarget({
  panelRef,
  select,
  accepting,
}: {
  panelRef: RefObject<HTMLElement | null>;
  select: (files: File[]) => void;
  accepting: boolean;
}) {
  const { t } = useTranslation();
  // Keep consuming file drops while blocked so the browser does not navigate to the file.
  const active = useFileDropZone(panelRef, select);
  return active && accepting ? (
    <div className={css.drop}>
      <Text size="H4">{t('featureUi.roomFiles.drop')}</Text>
    </div>
  ) : null;
}

function UploadConflict({
  conflict,
  onChoose,
  onClose,
}: {
  conflict: Conflict;
  onChoose: (name: string, replace: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const suggested = suggestedName(conflict.error);
  const [name, setName] = useState(suggested ?? conflict.upload.name);
  return (
    <FileDialog title={t('featureUi.roomFiles.upload')} onClose={onClose}>
      <Text size="T300">
        {conflict.replaceDisabled
          ? t('featureUi.roomFiles.uploadRenameOnly')
          : t('featureUi.roomFiles.uploadConflict')}
      </Text>
      <ChangeError error={conflict.attemptError} />
      {suggested && (
        <Text size="T300">{t('featureUi.roomFiles.suggested', { name: suggested })}</Text>
      )}
      <form
        className={css.stack}
        onSubmit={(event) => {
          event.preventDefault();
          onChoose(name, false);
        }}
      >
        <NameInput name={name} setName={setName} />
        <ConfirmButtons label={t('featureUi.roomFiles.rename')} onClose={onClose} />
      </form>
      <Button
        type="button"
        variant="Secondary"
        disabled={conflict.replaceDisabled}
        onClick={() => onChoose(conflict.upload.name, true)}
      >
        {t('featureUi.roomFiles.replace')}
      </Button>
    </FileDialog>
  );
}
