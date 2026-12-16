import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue, type Atom } from 'jotai';
import { Box, Icon, IconButton, Icons, Text, color } from 'folds';
import { UploadCard, UploadCardCancel, UploadCardError, UploadCardProgress } from './UploadCard';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaConfig } from '../../matrix/hooks/useMediaConfig';
import { useObjectURL } from '../../lib/hooks/useObjectURL';
import {
  isUploadItemReady,
  type TUploadItem,
  type TUploadMetadata,
  UploadStatus,
  useBindUploadAtom,
  type ZipFailureReason,
} from '../../matrix/state/upload';
import {
  canZipUploadItem,
  getTooLargeError,
  MEDIA_UPLOAD_SIZE_KEY,
} from '../roomInputAttachmentAccess';
import { roomUploadAtomFamily } from '../roomInputDrafts';
import {
  getMatrixUploadErrorMessage,
  isTooLargeError,
  toMatrixUploadError,
} from '../../matrix/matrix';
import { bytesToSize } from '../../lib/common';
import { revealDirectionControls } from '../../ui/directional';

import { KitButton } from '../../ui/kit/Button';

const fileNameOf = (file: { name?: string }): string => file.name ?? '';

const ZIP_FAILED_KEYS = {
  'too-large': 'sharedUi.uploadCardRenderer.zipFailedTooLarge',
  'no-savings': 'sharedUi.uploadCardRenderer.zipFailedNoSavings',
  error: 'sharedUi.uploadCardRenderer.zipFailedError',
} as const satisfies Record<ZipFailureReason, string>;

export { getTooLargeError };

function CompressingProgressLine({
  progressAtom,
  label,
  detail,
}: {
  progressAtom: Atom<number>;
  label: string;
  detail: string;
}) {
  const progress = useAtomValue(progressAtom);
  const percentage = Math.min(100, Math.max(0, Math.round(progress * 100)));
  return (
    <UploadCardProgress value={percentage} total={100} label={label}>
      {detail}
    </UploadCardProgress>
  );
}

type UploadErrorLineProps = {
  error: Error;
  fileSize: number;
  maxUploadSize?: number;
  onCompressToZip?: () => void;
  compressToZipLabel?: string;
  onRetry?: () => void;
  /** Text of the retry action. */
  retryLabel?: string;
};

/** Errors and recovery actions under a staged file. */
function UploadErrorLine({
  error,
  fileSize,
  maxUploadSize,
  onCompressToZip,
  compressToZipLabel,
  onRetry,
  retryLabel,
}: UploadErrorLineProps) {
  const message = getMatrixUploadErrorMessage(error, undefined, { fileSize, maxUploadSize });
  const tooLarge = isTooLargeError(error);
  return (
    <Box alignItems="Center" gap="200" justifyContent="SpaceBetween" wrap="Wrap">
      <UploadCardError>{message}</UploadCardError>
      {tooLarge && onCompressToZip ? (
        <KitButton size="sm" onClick={onCompressToZip}>
          {compressToZipLabel}
        </KitButton>
      ) : (
        !tooLarge &&
        onRetry && (
          <KitButton size="sm" tone="critical" onClick={onRetry}>
            {retryLabel}
          </KitButton>
        )
      )}
    </Box>
  );
}

type UploadHandlers = {
  /** Stores new metadata (such as the spoiler flag) for the item. */
  setMetadata: (item: TUploadItem, metadata: TUploadMetadata) => void;
  onRemove: (file: TUploadItem['file']) => void;
  /** Swaps a compressing or compressed attachment back to its original source file. */
  onUseOriginal?: (item: TUploadItem) => void;
  /** Losslessly compresses an oversized attachment into a `.zip` archive. */
  onCompressToZip?: (item: TUploadItem) => void;
  /** Whether per-item rewrite actions are allowed (false once enrolled in an active send). */
  canUseOriginal?: boolean;
};

// With `isEncrypted`, a file that is not encrypted must never upload.
type UploadCardRendererProps = UploadHandlers & {
  fileItem: TUploadItem;
  isEncrypted?: boolean;
  /** Starts uploading on mount; false defers encryption and upload until Send (Home). */
  autoUpload?: boolean;
  onDeferredRetry?: () => void;
};

/** A staged composer attachment: uploads on mount (unless deferred) and shows progress, errors and options. */
export const UploadCardRenderer = ({
  fileItem,
  isEncrypted,
  autoUpload = true,
  onDeferredRetry,
  setMetadata,
  onRemove,
  onUseOriginal,
  onCompressToZip,
  canUseOriginal = true,
}: UploadCardRendererProps) => {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const maxUploadSize = useMediaConfig()[MEDIA_UPLOAD_SIZE_KEY];
  const { file, originalFile, metadata, encInfo, prepError, compression } = fileItem;
  const isCompressing = compression?.status === 'compressing';
  const isZipFailed = compression?.status === 'zipFailed';
  const isReady = isUploadItemReady(fileItem);

  const compressingError = useMemo(
    () =>
      isCompressing
        ? toMatrixUploadError(new Error('The file is still compressing.'), 'create')
        : undefined,
    [isCompressing]
  );

  // Encryption failed or never happened in an encrypted room: refuse to send plaintext.
  const unencryptedError = useMemo(
    () =>
      !isCompressing && !isZipFailed && isEncrypted && !encInfo
        ? toMatrixUploadError(new Error('The file was not encrypted.'), 'create')
        : undefined,
    [isCompressing, isZipFailed, isEncrypted, encInfo]
  );
  const tooLargeError = useMemo(
    () => (isCompressing ? undefined : getTooLargeError(file.size, maxUploadSize)),
    [isCompressing, file.size, maxUploadSize]
  );

  const zipFailedError = useMemo(
    () =>
      isZipFailed
        ? toMatrixUploadError({ httpStatus: 413, message: 'File too large' }, 'upload')
        : undefined,
    [isZipFailed]
  );

  const bindBlockError =
    compressingError ?? prepError ?? unencryptedError ?? tooLargeError ?? zipFailedError;
  const { upload, startUpload, cancelUpload } = useBindUploadAtom(
    client,
    roomUploadAtomFamily(file),
    {
      // Only the encrypted blob is uploaded without its name; the name travels inside the event.
      hideFilename: encInfo !== undefined,
      // A file over the server's limit fails at once instead of waiting: a send in progress
      // skips failed files and goes on with the rest and the caption.
      blockUploadError: bindBlockError,
    }
  );

  // Deferred uploads stay unencrypted while Idle until Send commits to the destination room.
  const blockUploadError =
    prepError ??
    (autoUpload || upload.status === UploadStatus.Loading || upload.status === UploadStatus.Success
      ? unencryptedError
      : undefined);
  const blocked = blockUploadError ?? tooLargeError;

  useEffect(() => {
    // Compressing placeholders, failed zip attempts, and unpreparable files must never auto-upload.
    if (!autoUpload || !isReady || blockUploadError || upload.status !== UploadStatus.Idle) {
      return;
    }
    void startUpload();
  }, [autoUpload, isReady, blockUploadError, upload.status, startUpload]);

  const cancelAndRemove = () => {
    void cancelUpload();
    onRemove(file);
  };

  const mimeType = originalFile.type || file.type;
  // A staged picture shows itself instead of its type icon; the bytes never leave the browser.
  const previewUrl = useObjectURL(
    mimeType.startsWith('image/') && originalFile instanceof Blob ? originalFile : undefined
  );
  // Pictures and videos can be sent as spoilers (MSC4193); other files have no preview to hide.
  const canBeSpoiler = mimeType.startsWith('image/') || mimeType.startsWith('video/');
  const name = fileNameOf(originalFile) || fileNameOf(file);
  const showUseOriginal =
    onUseOriginal !== undefined &&
    canUseOriginal &&
    !prepError &&
    ((compression?.status === 'compressing' && compression.useOriginal !== undefined) ||
      (compression?.status === 'compressed' && compression.sourceFile !== undefined));
  const canCompressToZip =
    onCompressToZip !== undefined && canUseOriginal && canZipUploadItem(fileItem);
  const zipFailedMessage =
    !blockUploadError && compression?.status === 'zipFailed'
      ? compression.reason === 'too-large' && maxUploadSize !== undefined && maxUploadSize > 0
        ? t('sharedUi.uploadCardRenderer.zipFailedTooLargeWithMax', {
            maxSize: bytesToSize(maxUploadSize),
          })
        : t(ZIP_FAILED_KEYS[compression.reason])
      : undefined;

  const size =
    compression?.status === 'compressed'
      ? t('sharedUi.uploadCardRenderer.compressedSize', {
          originalSize: bytesToSize(compression.originalSize),
          compressedSize: bytesToSize(originalFile.size),
        })
      : bytesToSize(originalFile.size);
  const compressingLabel = t('sharedUi.uploadCardRenderer.compressing');
  const localError =
    (upload.status === UploadStatus.Success && fileItem.deliveryError) || zipFailedMessage;
  const uploadError = blocked ?? (upload.status === UploadStatus.Error ? upload.error : undefined);

  return (
    <UploadCard
      name={name}
      mimeType={mimeType}
      previewUrl={previewUrl}
      after={
        <>
          {!isCompressing && upload.status === UploadStatus.Success && (
            <Icon size="100" src={Icons.Check} style={{ color: color.Success.Main }} />
          )}
          {canBeSpoiler && (
            <IconButton
              type="button"
              size="300"
              radii="Pill"
              variant={metadata.markedAsSpoiler ? 'Warning' : 'SurfaceVariant'}
              aria-pressed={metadata.markedAsSpoiler}
              aria-label={t('sharedUi.uploadCardRenderer.spoiler')}
              onClick={() =>
                setMetadata(fileItem, { ...metadata, markedAsSpoiler: !metadata.markedAsSpoiler })
              }
            >
              <Icon src={Icons.EyeBlind} size="50" />
            </IconButton>
          )}
          <UploadCardCancel
            label={t('sharedUi.uploadCardRenderer.cancelUpload')}
            onClick={cancelAndRemove}
          />
        </>
      }
      bottom={
        localError ? (
          <UploadCardError>{localError}</UploadCardError>
        ) : (
          !isCompressing &&
          uploadError && (
            <UploadErrorLine
              error={uploadError}
              fileSize={upload.file.size}
              maxUploadSize={maxUploadSize}
              onCompressToZip={canCompressToZip ? () => onCompressToZip(fileItem) : undefined}
              compressToZipLabel={t('sharedUi.uploadCardRenderer.compressToZip')}
              onRetry={
                autoUpload ? (!blocked ? () => void startUpload() : undefined) : onDeferredRetry
              }
              retryLabel={t('sharedUi.uploadCardRenderer.retry')}
            />
          )
        )
      }
    >
      {compression?.status === 'compressing' ? (
        <CompressingProgressLine
          progressAtom={compression.progressAtom}
          label={compressingLabel}
          detail={t('sharedUi.msgTypeRenderers.fileMeta', { type: compressingLabel, size })}
        />
      ) : !localError && !uploadError && upload.status === UploadStatus.Loading ? (
        <UploadCardProgress
          value={upload.progress.loaded}
          total={upload.progress.total}
          label={revealDirectionControls(name)}
        >
          {size}
        </UploadCardProgress>
      ) : (
        <Text as="span" size="T200" priority="300">
          {size}
        </Text>
      )}
      {showUseOriginal && (
        <div>
          <KitButton size="sm" fill="None" onClick={() => onUseOriginal(fileItem)}>
            <Text as="span" size="T200">
              {t('sharedUi.uploadCardRenderer.useOriginal')}
            </Text>
          </KitButton>
        </div>
      )}
    </UploadCard>
  );
};
