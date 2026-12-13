import type { MatrixClient } from 'matrix-js-sdk';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';

export type InlineImageSize = { width: number; height: number };

const MAX_REMEMBERED_SIZES = 128;
const clientCaches = new Map<object, Map<string, InlineImageSize>>();
const registeredClients = new WeakSet<MatrixClient>();

export const plainInlineImageSizeKey = (mxcUri: string): string => `plain:${mxcUri}`;

export const encryptedInlineImageSizeKey = (url: string, sha256: string): string =>
  `enc:${url}|${sha256}`;

export const getInlineImageSize = (
  client: MatrixClient,
  key: string
): InlineImageSize | undefined => {
  const cache = clientCaches.get(client);
  const size = cache?.get(key);
  if (cache && size) {
    cache.delete(key);
    cache.set(key, size);
  }
  return size;
};

export const rememberInlineImageSize = (
  client: MatrixClient,
  key: string,
  width: number,
  height: number
): InlineImageSize | undefined => {
  if (
    isClientClosed(client) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  let cache = clientCaches.get(client);
  if (!cache) {
    cache = new Map();
    clientCaches.set(client, cache);
    if (!registeredClients.has(client)) {
      registeredClients.add(client);
      onClientClose(client, () => clientCaches.delete(client));
    }
  }
  const size = { width, height };
  cache.delete(key);
  cache.set(key, size);
  if (cache.size > MAX_REMEMBERED_SIZES) cache.delete(cache.keys().next().value!);
  return size;
};

export const clearInlineImageSizeCache = (): void => clientCaches.clear();
