import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';
import { isRecord } from '../../lib/isRecord';
import { encryptFile } from '../../matrix/matrix';
import { readEncryptedFile } from '../../matrix/protocol/encryptedFile';
import { allowlistedMediaInfo, ForwardError } from './forwardContent';

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
// A single server and opaque media ID, never a direct URL, query, path traversal, or redirect.
const validMxc = (value: unknown): value is string =>
  typeof value === 'string' && /^mxc:\/\/(?:[\w.-]+|\[[a-f\d:]+\])(?::\d+)?\/[\w~-]+$/i.test(value);

export async function forwardMedia(
  mx: MatrixClient,
  source: Record<string, unknown>,
  {
    sourceEncrypted,
    targetEncrypted,
    uploadLimit,
    signal,
    beforeUpload,
  }: {
    sourceEncrypted: boolean;
    targetEncrypted: boolean;
    uploadLimit?: number;
    signal?: AbortSignal;
    beforeUpload: () => void;
  }
): Promise<
  | { url: string; thumbnailInfo?: Record<string, unknown> }
  | { file: { url: string } & EncryptedAttachmentInfo }
> {
  const encryptedFile = readEncryptedFile(source.file);
  if ((sourceEncrypted || source.file !== undefined) && !targetEncrypted)
    throw new ForwardError('encrypted_to_plaintext');
  const uri = encryptedFile?.url ?? source.url;
  if (!validMxc(uri) || (source.file !== undefined && !encryptedFile))
    throw new ForwardError('invalidMedia');
  const maxBytes =
    typeof uploadLimit === 'number' && Number.isFinite(uploadLimit) && uploadLimit >= 0
      ? Math.min(uploadLimit, MAX_MEDIA_BYTES)
      : MAX_MEDIA_BYTES;
  const info = isRecord(source.info) ? source.info : {};
  // Plaintext MXC reuse checks optional sender-supplied info.size; encrypted upload checks actual downloaded bytes.
  if (typeof info.size === 'number' && info.size > maxBytes)
    throw new ForwardError('mediaTooLarge');
  if (!targetEncrypted) {
    const thumbnail = allowlistedMediaInfo(info.thumbnail_info);
    return {
      url: uri,
      ...(info.thumbnail_file === undefined &&
        validMxc(info.thumbnail_url) &&
        Number(thumbnail.size ?? 0) <= maxBytes && {
          thumbnailInfo: {
            thumbnail_url: info.thumbnail_url,
            thumbnail_info: thumbnail,
          },
        }),
    };
  }
  const mimetype = allowlistedMediaInfo(info).mimetype;
  const plain = await downloadCachedAttachment(
    mx,
    {
      mxcUri: uri,
      encryptedFile,
      mimeType: typeof mimetype === 'string' ? mimetype : undefined,
    },
    { maxBytes, signal }
  ).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    throw new ForwardError(
      error instanceof AttachmentByteLimitError ? 'mediaTooLarge' : 'invalidMedia'
    );
  });
  if (plain.size > maxBytes) throw new ForwardError('mediaTooLarge');
  const {
    file,
    encInfo: { key, iv, hashes, v },
  } = await encryptFile(plain);
  signal?.throwIfAborted();
  beforeUpload();
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const { content_uri: url } = await mx.uploadContent(file, {
      includeFilename: false,
      abortController,
    });
    if (!validMxc(url)) throw new ForwardError('invalidMedia');
    return { file: { url, key, iv, hashes, v } };
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
