import type { createStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import type { ThreadModelContent } from '../matrix/protocol/threadModel';
import { isTooLargeError } from '../matrix/matrix';
import { isUploadItemReady, type TUploadItem, UploadStatus } from '../matrix/state/upload';
import { createPendingSubmissionLifecycle, isPendingThreadWatched } from './pendingSubmissions';
import {
  hasMissingPasteAttachmentForText,
  hasPasteMarkerInText,
  prepareAndUploadDeferredAttachments,
  type AttachmentSnapshot,
  type RoomInputAttachmentAccess,
} from './roomInputAttachmentAccess';
import { roomUploadAtomFamily, type StagedList } from './roomInputDrafts';
import { getRoomInputSendMode } from './roomInputSendSession';
import type { StartRoomInputSendSessionOptions } from './useRoomInputSendSessionController';

type Attempt = Parameters<typeof prepareAndUploadDeferredAttachments>[0];

type DeferredSubmission = {
  store: ReturnType<typeof createStore>;
  mx: MatrixClient;
  room: Room;
  composerContext: { roomId: string; threadId?: string };
  stagedDraftKey: string;
  options: StartRoomInputSendSessionOptions &
    Required<Pick<StartRoomInputSendSessionOptions, 'submissionId' | 'projection'>>;
  threadingEnabled: boolean;
  snapshot: AttachmentSnapshot;
  itemsAtom: StagedList;
  prepareForSend: Attempt['prepareForSend'];
  uploadItem: NonNullable<Attempt['uploadItem']>;
  protectPasteItems: RoomInputAttachmentAccess['protectPasteItems'];
  captureDraft: () => Descendant[] | undefined;
  restoreDraft: (fragment: Descendant[]) => void;
  takeRootModel: () => ThreadModelContent | undefined;
  restoreRootModel: (content: ThreadModelContent) => void;
  sameAccount: () => boolean;
  mounted: () => boolean;
  composerClosed: { current: (() => void) | undefined };
  startSend: (options: StartRoomInputSendSessionOptions) => Promise<void>;
};

/** Prepares a captured shared draft in its destination before giving it to the send controller. */
export const prepareDeferredPendingSubmission = async ({
  store,
  mx,
  room,
  composerContext,
  stagedDraftKey,
  options,
  threadingEnabled,
  snapshot: { staged, enrolled },
  itemsAtom,
  prepareForSend,
  uploadItem,
  protectPasteItems,
  captureDraft,
  restoreDraft,
  takeRootModel,
  restoreRootModel,
  sameAccount,
  mounted,
  composerClosed,
  startSend,
}: DeferredSubmission) => {
  const { submissionId, projection, textContent } = options;
  const canSend = () => options.beforeSend?.(room) !== false;
  const originals = new Set(
    staged
      .filter(
        (item) => isUploadItemReady(item) && !enrolled.some((held) => held.file === item.file)
      )
      .map((item) => item.originalFile)
  );
  const selected = () => store.get(itemsAtom).filter((item) => originals.has(item.originalFile));
  const orderedFiles = () => selected().map(({ file }) => file);
  const abort = new AbortController();
  const aborted = new Promise<undefined>((resolve) => {
    abort.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const cancel = () => abort.abort();
  const isAborted = () => abort.signal.aborted || !sameAccount();
  let waitingForRecovery: (() => boolean) | undefined;
  const onPaneClosed = () => {
    if (waitingForRecovery?.() === false) cancel();
  };
  const lifecycle = createPendingSubmissionLifecycle(
    store,
    mx,
    {
      submissionId,
      origin: projection.origin,
      roomId: room.roomId,
      composerContext,
      stagedDraftKey,
      mode: getRoomInputSendMode({
        attachmentCount: originals.size,
        hasText: Boolean(textContent),
        threadId: composerContext.threadId,
        threadingEnabled,
      }),
    },
    textContent,
    { cancel, onAccountExit: cancel, onPaneClosed }
  );
  const publishPreparing = () => {
    if (!waitingForRecovery && !isAborted())
      lifecycle.publish({ phase: 'uploading', orderedFiles: orderedFiles() });
  };
  const releaseInitial = protectPasteItems(staged);
  let releasePrepared: (() => void) | undefined;
  const releaseLeases = () => {
    releasePrepared?.();
    releaseInitial();
  };
  let handedOff = false;
  let fallback: Descendant[] | undefined;
  let rootModel: ThreadModelContent | undefined;
  composerClosed.current = onPaneClosed;
  const stopWatching = store.sub(itemsAtom, publishPreparing);
  try {
    rootModel = takeRootModel();
    fallback = captureDraft();
    publishPreparing();
    const paneOpened = Boolean(
      threadingEnabled && originals.size && projection.thread?.open(submissionId)
    );
    let items: TUploadItem[] = [];
    while (!isAborted()) {
      // Retry keeps the original caption and destination, using the cards' latest preparation.
      // eslint-disable-next-line no-await-in-loop
      const result = await Promise.race([
        aborted,
        prepareAndUploadDeferredAttachments({
          room,
          items: selected(),
          batchItems: staged,
          textContent,
          prepareForSend,
          uploadItem,
          isAborted,
          onPrepared: (prepared) => {
            releasePrepared?.();
            releasePrepared = protectPasteItems(prepared);
          },
        }),
      ]);
      if (!result || result.aborted || isAborted() || !canSend()) return;
      // A file can be removed after its own upload finishes while the batch is still running.
      const current = selected();
      const uploadedFiles = new Set(result.uploadedItems.map(({ file }) => file));
      items = current.filter(({ file }) => uploadedFiles.has(file));
      const failed = current.filter(({ file }) => !uploadedFiles.has(file));
      // A failed paste still on the board can be retried. A missing card cannot.
      if (result.missingPasteMarker && !hasPasteMarkerInText(textContent, failed)) return;
      if (failed.length === 0) break;
      const errors = failed.flatMap((item) => {
        const upload = store.get(roomUploadAtomFamily(item.file));
        return upload.status === UploadStatus.Error ? [upload.error] : [];
      });
      const tooLarge = errors.some(isTooLargeError);
      // A 413 belongs in the pane only while it is visible. Otherwise restore the draft for Compress.
      const canRecover = () =>
        (!tooLarge && mounted()) || isPendingThreadWatched(mx, submissionId, projection.thread);
      if (!canRecover()) return;
      waitingForRecovery = canRecover;
      const choice = new Promise<'retry' | 'text-only'>((resolve) =>
        lifecycle.publish({
          phase: 'failed',
          orderedFiles: orderedFiles(),
          error: errors[0],
          retry: !tooLarge && failed.some(isUploadItemReady) ? () => resolve('retry') : undefined,
          sendTextOnly: () => resolve('text-only'),
        })
      );
      // eslint-disable-next-line no-await-in-loop
      const next = await Promise.race([aborted, choice]);
      waitingForRecovery = undefined;
      if (next === 'text-only') {
        items = [];
        break;
      }
      publishPreparing();
    }
    if (
      isAborted() ||
      (!textContent && !items.length) ||
      !canSend() ||
      hasMissingPasteAttachmentForText(textContent, staged, items)
    )
      return;
    stopWatching();
    const sendOptions = {
      ...options,
      projection: { ...projection, paneOpened },
      rootModel: rootModel ?? null,
      batch: { fileItems: items },
      completeWithinCall: items.length > 0 && !paneOpened,
      composerFallback: fallback,
      composerAlreadyReset: Boolean(textContent),
      onTextConsumed: () => {
        fallback = undefined;
        releaseLeases();
      },
    };
    rootModel = undefined;
    try {
      await startSend(sendOptions);
      handedOff = true;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[room-input] could not send the message', error);
    }
  } finally {
    stopWatching();
    composerClosed.current = undefined;
    lifecycle.clear();
    if (!handedOff) {
      if (fallback) restoreDraft(fallback);
      releaseLeases();
    }
    if (rootModel && sameAccount()) restoreRootModel(rootModel);
  }
};
