import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { markClientClosed } from '../../matrix/client/closeClient';
import {
  clearInlineImageSizeCache,
  encryptedInlineImageSizeKey,
  getInlineImageSize,
  plainInlineImageSizeKey,
  rememberInlineImageSize,
} from './inlineImageSizeCache';

afterEach(clearInlineImageSizeCache);

describe('inline image sizes', () => {
  const key = plainInlineImageSizeKey('mxc://example/chart');

  it('evicts the least recently used size once a client exceeds 128 entries', () => {
    const client = {} as MatrixClient;
    for (let i = 0; i < 128; i += 1) {
      rememberInlineImageSize(client, plainInlineImageSizeKey(`mxc://example/image${i}`), 640, 480);
    }
    const first = 'plain:mxc://example/image0';
    expect(getInlineImageSize(client, first)).toEqual({ width: 640, height: 480 });
    rememberInlineImageSize(client, key, 400, 300);
    expect(getInlineImageSize(client, first)).toBeDefined();
    expect(getInlineImageSize(client, 'plain:mxc://example/image1')).toBeUndefined();
    expect(getInlineImageSize(client, 'plain:mxc://example/image2')).toBeDefined();
    expect(getInlineImageSize(client, key)).toEqual({ width: 400, height: 300 });
  });

  it.each([
    [0, 300],
    [400, -1],
    [Infinity, 300],
    [400, NaN],
  ])('rejects invalid dimensions %s × %s', (width, height) => {
    const client = {} as MatrixClient;
    rememberInlineImageSize(client, key, width, height);
    expect(getInlineImageSize(client, key)).toBeUndefined();
  });

  it('isolates clients and forgets a closed client, even if a late load event writes to it', () => {
    const client = {} as MatrixClient;
    const other = {} as MatrixClient;
    rememberInlineImageSize(client, key, 400, 300);
    rememberInlineImageSize(other, key, 800, 600);
    expect(getInlineImageSize(client, key)).toEqual({ width: 400, height: 300 });
    markClientClosed(client);
    expect(getInlineImageSize(client, key)).toBeUndefined();
    rememberInlineImageSize(client, key, 500, 350);
    expect(getInlineImageSize(client, key)).toBeUndefined();
    expect(getInlineImageSize(other, key)).toEqual({ width: 800, height: 600 });
  });

  it('clears plain and encrypted sizes for all clients', () => {
    const client = {} as MatrixClient;
    const other = {} as MatrixClient;
    const encryptedKey = encryptedInlineImageSizeKey('mxc://example/chart', 'synthetic-hash');
    rememberInlineImageSize(client, key, 400, 300);
    rememberInlineImageSize(other, encryptedKey, 800, 600);
    clearInlineImageSizeCache();
    expect(getInlineImageSize(client, key)).toBeUndefined();
    expect(getInlineImageSize(other, encryptedKey)).toBeUndefined();
  });
});
