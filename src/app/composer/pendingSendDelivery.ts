import type { createStore } from 'jotai';
import type { IContent, MatrixClient, Room } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import type { TUploadContent } from '../matrix/matrix';
import type { ThreadModelContent } from '../matrix/protocol/threadModel';
import type { TUploadItem } from '../matrix/state/upload';
import {
  createPendingSubmissionLifecycle,
  type SubmissionIdentity,
  type SubmissionProjection,
} from './pendingSubmissions';
import { transferUploadClaims, type RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import {
  getRoomInputSendMode,
  type RoomInputSendFailure,
  type RoomInputSendSessionState,
} from './roomInputSendSession';
import type {
  RoomInputSendContext,
  StartRoomInputSendSessionOptions,
} from './useRoomInputSendSessionController';

type Store = ReturnType<typeof createStore>;
export type ComposerContext = Pick<RoomInputSendContext, 'roomId' | 'threadId'>;

export type CapturedDraftOwner = {
  restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
  restoreStoredText?: (roomId: string, fragment: Descendant[], threadId?: string) => void;
  restoreRootModelDraft?: (room: Room, content: ThreadModelContent) => void;
};

export const restoreCapturedDraft = (
  {
    composer,
    composerContext,
    room,
    fragment,
    rootModel,
  }: {
    composer: CapturedDraftOwner;
    composerContext: ComposerContext;
    room: Room;
    fragment?: Descendant[];
    rootModel?: ThreadModelContent | null;
  },
  accountExit = false
) => {
  if (!accountExit && rootModel) composer.restoreRootModelDraft?.(room, rootModel);
  if (!fragment) return;
  if (accountExit)
    composer.restoreStoredText?.(composerContext.roomId, fragment, composerContext.threadId);
  else composer.restoreText(composerContext, fragment);
};

export type QueuedSend = {
  start: () => void;
  adoptFiles: (attachments: RoomInputAttachmentAccess) => void;
  files?: TUploadContent[];
  skipFiles: TUploadContent[];
};

type QueuedOptions = StartRoomInputSendSessionOptions & {
  context: RoomInputSendContext;
  composerContext: ComposerContext;
};

/** Owns the file claims and pending row until the queued submission is dispatched. */
export const enqueuePendingSend = (
  store: Store,
  mx: MatrixClient,
  options: QueuedOptions,
  {
    queue,
    composer,
    items,
    openPane,
    start,
    notify,
  }: {
    queue: QueuedSend[];
    composer: CapturedDraftOwner & { attachments: RoomInputAttachmentAccess };
    items?: TUploadItem[];
    openPane: (id: string, items: TUploadItem[]) => boolean;
    start: (options: QueuedOptions, files?: TUploadContent[]) => Promise<void> | undefined;
    notify: () => void;
  }
) => {
  const { submissionId, projection, context, composerContext, textContent } = options;
  const { roomId, room } = context;
  const files = items?.map(({ file }) => file);
  let claimOwner = composer.attachments;
  const release = () => {
    if (files?.length) claimOwner.clearEnrollment(files);
  };
  let pending: ReturnType<typeof createPendingSubmissionLifecycle> | undefined;
  let queuedProjection = projection;
  const entry: QueuedSend = {
    files,
    skipFiles: [...(options.skipFiles ?? [])],
    adoptFiles: (next) => {
      if (claimOwner === next || !files?.length) return;
      const staged = claimOwner.snapshot(roomId).staged.filter(({ file }) => files.includes(file));
      transferUploadClaims(claimOwner, next, roomId, staged);
      claimOwner = next;
    },
    start: () => {
      // Delivery takes over enrollment synchronously, if the file is still on its board.
      release();
      start({ ...options, projection: queuedProjection, skipFiles: entry.skipFiles }, files)?.catch(
        (error: unknown) => {
          pending?.clear();
          // eslint-disable-next-line no-console
          console.warn('[room-input] could not send the queued message', error);
        }
      );
    },
  };
  queue.push(entry);
  if (items?.length) claimOwner.enroll(items);
  if (submissionId && projection && items && files) {
    const cancel = (accountExit = false) => {
      const index = queue.indexOf(entry);
      if (index === -1) return;
      queue.splice(index, 1);
      release();
      // Older queued callers may still read the board at dispatch.
      queue.forEach((other) => other.skipFiles.push(...files));
      pending?.clear();
      restoreCapturedDraft(
        {
          composer,
          composerContext,
          room,
          fragment: options.composerFallback,
          rootModel: options.rootModel,
        },
        accountExit
      );
      options.onTextConsumed?.(options.composerFallback);
      notify();
    };
    pending = createPendingSubmissionLifecycle(
      store,
      mx,
      {
        submissionId,
        origin: projection.origin,
        roomId,
        composerContext,
        stagedDraftKey: options.originDraft?.stagedDraftKey,
        mode: getRoomInputSendMode({
          ...context,
          attachmentCount: files.length,
          hasText: Boolean(textContent),
        }),
      },
      textContent,
      { cancel: () => cancel(), onAccountExit: () => cancel(true) }
    );
    pending.publish({ phase: 'uploading', orderedFiles: files });
    // Decide at capture, not at dispatch.
    queuedProjection = {
      ...projection,
      paneOpened: projection.paneOpened ?? openPane(submissionId, items),
    };
  }
  notify();
};

export type PendingDeliveryUpdate = 'uploading' | 'sending' | 'sent' | RoomInputSendFailure;

type PendingSend = Omit<SubmissionIdentity, 'origin'> &
  Pick<
    RoomInputSendSessionState,
    | 'orderedFiles'
    | 'firstSendStarted'
    | 'rootEventId'
    | 'blockedRoot'
    | 'cancelled'
    | 'failedFiles'
  > & {
    textContent?: IContent;
    composer: { attachments: RoomInputAttachmentAccess; retryUpload?: (item: TUploadItem) => void };
    releasedFiles?: TUploadContent[];
    error?: unknown;
  };

export const bindPendingSend = (
  store: Store,
  mx: MatrixClient,
  session: PendingSend,
  { origin }: SubmissionProjection,
  { wake, abort }: { wake: () => void; abort: (accountExit: boolean) => void }
) => {
  const { submissionId, roomId, composerContext, stagedDraftKey, mode, textContent } = session;
  const lifecycle = createPendingSubmissionLifecycle(
    store,
    mx,
    { submissionId, roomId, composerContext, stagedDraftKey, mode, origin },
    textContent,
    {
      cancel: () => {
        if (!session.firstSendStarted) abort(false);
      },
      onAccountExit: () => abort(true),
      onPaneClosed: wake,
    }
  );
  return (update: PendingDeliveryUpdate) => {
    if (session.cancelled) return;
    const { firstSendStarted, orderedFiles, rootEventId } = session;
    const state = { firstSendStarted, orderedFiles, rootEventId };
    if (typeof update === 'string') {
      lifecycle.publish({ ...state, phase: update });
      return;
    }
    const retryUploads = session.composer.retryUpload && update.retryUploads.length > 0;
    lifecycle.publish({
      ...state,
      phase: 'failed',
      error: session.error ?? update.error,
      retry:
        update.retrySend || retryUploads
          ? () => {
              session.blockedRoot = false;
              session.failedFiles.clear();
              session.error = undefined;
              const { attachments, retryUpload } = session.composer;
              attachments.snapshot(roomId).staged.forEach((item) => {
                if (update.retryUploads.includes(item.file)) retryUpload?.(item);
              });
              wake();
            }
          : undefined,
      sendTextOnly: update.sendTextOnly
        ? () => {
            if (session.firstSendStarted) return;
            session.releasedFiles = orderedFiles;
            session.orderedFiles = [];
            session.blockedRoot = false;
            session.failedFiles.clear();
            session.error = undefined;
            session.composer.attachments.clearEnrollment(orderedFiles);
            wake();
          }
        : undefined,
    });
  };
};
