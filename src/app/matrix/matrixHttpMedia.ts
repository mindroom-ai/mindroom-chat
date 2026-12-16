import { decryptAttachment, encryptAttachment } from 'browser-encrypt-attachment';
import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline } from '../lib/combineAbortSignals';
import { assertDispatchAuthorized, type DispatchAuthority } from '../lib/mindroomHttp';
import { MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import { withCloudflareAccessToken } from './client/matrixClientFactory';
import {
  authenticatedMediaRequestInit,
  mxcUrlToHttp,
  supportsAuthenticatedMedia,
} from './mediaUrl';
import { parseEncryptedHttpBody, utf8Bytes, type EncryptedHttpBody } from './matrixHttpEncoding';
import { MXC_IO_MAX_TIMEOUT_MS } from './matrixHttpProtocol';

const OCTETS = 'application/octet-stream';
export const bodyTooLarge = () => new MindroomServerError('MindRoom HTTP body is too large.', 413);

const readBounded = async (
  stream: ReadableStream<Uint8Array> | null,
  cap: number,
  signal: AbortSignal,
  overflow?: () => Error
) => {
  const reader = stream?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      signal.throwIfAborted();
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        throw overflow?.() ?? bodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    void reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/** Serialize once, retaining the boundary from the same multipart body that gets sent. */
export const normalizeRequestBody = async (
  body: BodyInit | null | undefined,
  cap: number,
  signal: AbortSignal
) => {
  if (body == null) return { bytes: new Uint8Array() };
  if (body instanceof ReadableStream)
    throw new TypeError('Matrix HTTP does not accept a streaming request body.');
  const size =
    body instanceof Blob
      ? body.size
      : ArrayBuffer.isView(body) || body instanceof ArrayBuffer
        ? body.byteLength
        : typeof body === 'string'
          ? utf8Bytes(body)
          : undefined;
  if (size !== undefined && size > cap) throw bodyTooLarge();
  const response = new Response(body);
  return {
    bytes: await readBounded(response.body, cap, signal),
    contentType: response.headers.get('content-type') ?? undefined,
  };
};

export const uploadEncryptedHttpBody = async (
  mx: MatrixClient,
  bytes: Uint8Array<ArrayBuffer>,
  cap: number,
  signal: AbortSignal,
  authorize?: DispatchAuthority
): Promise<EncryptedHttpBody> => {
  if (!bytes.length || bytes.length > cap) throw bodyTooLarge();
  signal.throwIfAborted();
  const deadline = abortDeadline(MXC_IO_MAX_TIMEOUT_MS, signal);
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  deadline.signal.addEventListener('abort', abort, { once: true });
  try {
    const { data, info } = await untilAborted(
      encryptAttachment(bytes.slice().buffer),
      deadline.signal
    );
    deadline.signal.throwIfAborted();
    assertDispatchAuthorized(authorize);
    const { content_uri: url } = await untilAborted(
      mx.uploadContent(new Uint8Array(data), {
        type: OCTETS,
        name: 'payload.bin.enc',
        includeFilename: false,
        abortController,
      }),
      deadline.signal
    );
    const media = parseEncryptedHttpBody(
      { ...info, url, mimetype: OCTETS, size: bytes.length },
      cap
    );
    if (!media)
      throw new MindroomServerError('The homeserver did not return a usable MXC URI.', 502);
    return media;
  } finally {
    deadline.stop();
    deadline.signal.removeEventListener('abort', abort);
  }
};

const authMedia = new WeakMap<MatrixClient, Promise<boolean>>();
const authenticated = (mx: MatrixClient) => {
  let supported = authMedia.get(mx);
  if (!supported) {
    supported = mx
      .getVersions()
      .then(supportsAuthenticatedMedia)
      .catch((error: unknown) => {
        authMedia.delete(mx);
        throw error;
      });
    authMedia.set(mx, supported);
  }
  return supported;
};

export const downloadEncryptedHttpBody = async (
  mx: MatrixClient,
  descriptor: EncryptedHttpBody,
  cap: number,
  signal: AbortSignal
) => {
  const media = parseEncryptedHttpBody(descriptor, cap);
  if (!media) throw new MindroomServerError('Invalid encrypted MindRoom body.', 400);
  signal.throwIfAborted();
  const decryptFailed = () =>
    new MindroomServerError('MindRoom encrypted body failed verification.', 400, {
      code: 'mxc_decrypt_failed',
    });
  const stop = new AbortController();
  const deadline = abortDeadline(MXC_IO_MAX_TIMEOUT_MS, signal, stop.signal);
  try {
    const useAuth = await untilAborted(authenticated(mx), deadline.signal);
    const url = mxcUrlToHttp(mx, media.url, useAuth, undefined, undefined, undefined, false, false);
    if (url === null) throw new MindroomServerError('The homeserver has no MXC download URL.', 0);
    const response = await fetch(
      url,
      withCloudflareAccessToken(url, {
        ...authenticatedMediaRequestInit(mx, url),
        signal: deadline.signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      })
    );
    if (!response.ok) {
      stop.abort();
      throw new MindroomServerError('MindRoom encrypted body download failed.', 502);
    }
    const ciphertext = await readBounded(
      response.body,
      Math.min(media.size, cap),
      deadline.signal,
      () => {
        stop.abort();
        return decryptFailed();
      }
    );
    const plaintext = await untilAborted(
      decryptAttachment(ciphertext.buffer, media),
      deadline.signal
    ).catch((error: unknown) => {
      if (deadline.signal.aborted) throw error;
      throw decryptFailed();
    });
    if (plaintext.byteLength !== media.size) throw decryptFailed();
    return new Uint8Array(plaintext);
  } finally {
    deadline.stop();
  }
};
