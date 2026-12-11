import { useAtomValue } from 'jotai';
import { useEffect, useMemo } from 'react';
import { Box, Text } from 'folds';
import classNames from 'classnames';
import type { MatrixClient } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { createUploadFamilyObserverAtom, UploadStatus } from '../matrix/state/upload';
import { getMatrixUploadErrorMessage } from '../matrix/matrix';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { Chip, Header, Surface } from '../ui/glass/GlassPrimitives';
import { ownDirectionLine, revealDirectionControls } from '../ui/directional';
import { roomUploadAtomFamily } from './roomInputDrafts';
import { usePendingSubmission } from './pendingSubmissions';
import { UploadCard, UploadCardError, UploadCardProgress } from './upload/UploadCard';
import * as css from './PendingSubmissionPane.css';

export function PendingSubmissionPane({
  mx,
  submissionId,
  composerRoomId,
  pane,
  docked,
}: {
  mx: MatrixClient;
  submissionId: string;
  composerRoomId?: string;
  pane?: {
    dismiss: (id: string) => void;
    promote: (id: string, roomId: string, eventId: string) => boolean;
  };
  docked?: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = usePendingSubmission(mx, submissionId, Boolean(pane));
  const files = snapshot?.orderedFiles;
  const uploads = useAtomValue(
    useMemo(() => createUploadFamilyObserverAtom(roomUploadAtomFamily, [...(files ?? [])]), [files])
  );
  const { roomId, rootEventId } = snapshot ?? {};
  useEffect(() => {
    if (!snapshot) pane?.dismiss(submissionId);
    else if (roomId && rootEventId) pane?.promote(submissionId, roomId, rootEventId);
  }, [pane, roomId, rootEventId, snapshot, submissionId]);
  if (!snapshot) return null;
  const otherDestination = composerRoomId !== undefined && composerRoomId !== snapshot.roomId;
  const { phase, firstSendStarted, cancel, retry, sendTextOnly } = snapshot;
  if (!pane && (phase === 'sent' || (phase === 'failed' && !retry && !sendTextOnly && !cancel)))
    return null;
  const status = (
    <>
      {otherDestination && (
        <Text size="T200" {...ownDirectionLine}>
          {t('allThreads.composer.postToRoom', {
            room: revealDirectionControls(mx.getRoom(snapshot.roomId)?.name || snapshot.roomId),
          })}
        </Text>
      )}
      <Text role="status" size="T200" priority="400">
        {phase === 'failed'
          ? t('mindroomUi.messages.pendingSendIndicator.messageFailedToSend')
          : phase === 'uploading'
            ? t('composer.pendingSubmission.queued')
            : t('thread.aria.messageSending')}
      </Text>
    </>
  );
  const actions = (retry || sendTextOnly || cancel) && (
    <Box className={pane ? css.Actions : css.RowActions} gap="200" wrap="Wrap">
      {phase === 'failed' && retry && (
        <Chip type="button" onClick={retry}>
          {t('sharedUi.uploadCardRenderer.retry')}
        </Chip>
      )}
      {!firstSendStarted && sendTextOnly && (
        <Chip type="button" onClick={sendTextOnly}>
          {t('composer.pendingSubmission.sendTextOnly')}
        </Chip>
      )}
      {!firstSendStarted && cancel && (
        <Chip type="button" onClick={cancel}>
          {t('threadActions.cancel')}
        </Chip>
      )}
    </Box>
  );

  return (
    <Surface
      level="panel"
      className={pane ? classNames(css.Pane, docked && css.DockedPane) : css.Row}
      data-pending-submission={pane ? 'thread' : 'row'}
    >
      {pane && (
        <Header size="500" className={SheetTitleBar}>
          <Chip type="button" style={{ flexShrink: 0 }} onClick={() => pane.dismiss(submissionId)}>
            {t('thread.back')}
          </Chip>
          <Text as="h2" size="H4" truncate>
            {t('composer.pendingSubmission.startingThread')}
          </Text>
        </Header>
      )}
      <div className={classNames(css.Body, pane && css.ScrollableBody)}>
        {pane ? (
          status
        ) : (
          <div className={css.RowTop}>
            <Box direction="Column" gap="100" style={{ minInlineSize: 0 }}>
              {status}
            </Box>
            {actions}
          </div>
        )}
        {snapshot.captionPreview && (
          <Text size="T300" {...ownDirectionLine} className={css.Caption}>
            {snapshot.captionPreview}
          </Text>
        )}
        {uploads.map((upload, index) => (
          <UploadCard
            key={`${index}:${upload.file.name}`}
            bottom={
              upload.status === UploadStatus.Loading ? (
                <UploadCardProgress
                  sentBytes={upload.progress.loaded}
                  totalBytes={upload.progress.total}
                />
              ) : upload.status === UploadStatus.Error ? (
                <UploadCardError>
                  {getMatrixUploadErrorMessage(upload.error, undefined, {
                    fileSize: upload.file.size,
                  })}
                </UploadCardError>
              ) : undefined
            }
          >
            <Text size="T200" truncate {...ownDirectionLine}>
              {revealDirectionControls(upload.file.name)}
            </Text>
            {upload.status === UploadStatus.Idle && (
              <Text size="T200" priority="400">
                {t('composer.pendingSubmission.preparing')}
              </Text>
            )}
            {upload.status === UploadStatus.Success && (
              <Text size="T200" priority="400">
                {t('composer.pendingSubmission.ready')}
              </Text>
            )}
          </UploadCard>
        ))}
      </div>
      {pane && actions}
    </Surface>
  );
}
