import type { createStore } from 'jotai';
import type { IContent, MatrixClient } from 'matrix-js-sdk';
import { isTooLargeError, type TUploadContent } from '../matrix/matrix';
import { type TUploadItem, type Upload, UploadStatus } from '../matrix/state/upload';
import {
  createPendingSubmissionLifecycle,
  hasSubmissionPasteMarker,
  type PendingSubmissionSnapshot,
  type SubmissionIdentity,
  type SubmissionProjection,
} from './pendingSubmissions';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import type { RoomInputSendSessionState } from './roomInputSendSession';

type PendingSend = Pick<
  RoomInputSendSessionState,
  | 'submissionId'
  | 'mode'
  | 'orderedFiles'
  | 'textPending'
  | 'firstSendStarted'
  | 'rootEventId'
  | 'blockedRoot'
  | 'failedFiles'
  | 'holdTextOnFailure'
  | 'cancelled'
> &
  Pick<SubmissionIdentity, 'roomId' | 'composerContext' | 'stagedDraftKey'> & {
    textContent?: IContent;
    projection?: SubmissionProjection;
    composer: { attachments: RoomInputAttachmentAccess; retryUpload?: (item: TUploadItem) => void };
    releasedFiles?: TUploadContent[];
    error?: unknown;
    publish?: (phase: PendingSubmissionSnapshot['phase'], error?: unknown) => void;
  };

export const bindPendingSend = (
  store: ReturnType<typeof createStore>,
  mx: MatrixClient,
  session: PendingSend,
  { origin }: SubmissionProjection,
  {
    wake,
    abort,
    uploads,
  }: { wake: () => void; abort: (accountExit: boolean) => void; uploads: () => Upload[] }
) => {
  const lifecycle = createPendingSubmissionLifecycle(
    store,
    mx,
    {
      submissionId: session.submissionId,
      roomId: session.roomId,
      composerContext: session.composerContext,
      stagedDraftKey: session.stagedDraftKey,
      mode: session.mode,
      origin,
    },
    session.textContent,
    {
      cancel: () => {
        if (!session.firstSendStarted) abort(false);
      },
      onAccountExit: () => abort(true),
      onPaneClosed: wake,
    }
  );
  const hasPasteMarker = hasSubmissionPasteMarker(session.textContent);
  session.publish = (phase, error) => {
    if (session.cancelled) return;
    const { firstSendStarted, orderedFiles, rootEventId } = session;
    const failedSends = session.failedFiles.size > 0;
    const recoverable =
      phase === 'failed' &&
      (session.projection?.paneOpened || failedSends || (!firstSendStarted && !hasPasteMarker));
    const retryable =
      recoverable && session.composer.retryUpload
        ? uploads().filter(
            (upload) =>
              upload.status === UploadStatus.Error &&
              orderedFiles.includes(upload.file) &&
              !isTooLargeError(upload.error)
          )
        : [];
    lifecycle.publish({
      phase,
      error,
      firstSendStarted,
      orderedFiles,
      rootEventId,
      hideCancel: phase === 'failed' && !recoverable,
      retry:
        recoverable && (session.blockedRoot || failedSends || retryable.length > 0)
          ? () => {
              session.blockedRoot = false;
              session.failedFiles.clear();
              session.error = undefined;
              session.composer.attachments.snapshot(session.roomId).staged.forEach((item) => {
                if (retryable.some(({ file }) => file === item.file))
                  session.composer.retryUpload?.(item);
              });
              wake();
            }
          : undefined,
      sendTextOnly:
        recoverable && session.textPending
          ? () => {
              if (session.firstSendStarted) return;
              session.releasedFiles = orderedFiles;
              session.orderedFiles = [];
              session.blockedRoot = false;
              session.failedFiles.clear();
              session.holdTextOnFailure = false;
              session.composer.attachments.clearEnrollment([...orderedFiles]);
              wake();
            }
          : undefined,
    });
  };
};
