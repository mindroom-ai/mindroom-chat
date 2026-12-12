import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { decryptFile, encryptFile } from '../../matrix/matrix';
import type { IEncryptedFile } from '../../matrix/types/common';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { forwardMedia } from './forwardMedia';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const origin = 'mxc://example.org/photo';
const thumbnail = 'mxc://example.org/thumb';
const uploaded = 'mxc://example.org/reencrypted';
const plainSource = {
  url: origin,
  info: {
    size: 8,
    mimetype: 'image/png',
    thumbnail_url: thumbnail,
    thumbnail_info: { w: 3, size: 5, additional: 'private' },
  },
};
const reuse = { sourceEncrypted: false, targetEncrypted: false, beforeUpload: vi.fn() };

it('reuses only valid plaintext MXC, retaining a safe thumbnail only when not encrypted', async () => {
  const { mx } = makeUiRoom();
  expect(await forwardMedia(mx, plainSource, reuse)).toEqual({
    url: origin,
    thumbnailInfo: { thumbnail_url: thumbnail, thumbnail_info: { w: 3, size: 5 } },
  });
  expect(
    await forwardMedia(
      mx,
      { ...plainSource, info: { ...plainSource.info, thumbnail_file: {} } },
      reuse
    )
  ).toEqual({ url: origin });
  for (const url of [
    'https://example.org/photo',
    'mxc://example.org/..',
    'mxc://example.org/id?query',
    'mxc://evil@example.org/photo',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(forwardMedia(mx, { url }, reuse)).rejects.toThrow('invalidMedia');
  }
  await expect(forwardMedia(mx, plainSource, { ...reuse, uploadLimit: 7 })).rejects.toThrow(
    'mediaTooLarge'
  );
  expect(downloadCachedAttachment).not.toHaveBeenCalled();
});

it.each([false, true])(
  'uses fresh keys and encrypted upload for an encrypted target (source encrypted: %s)',
  async (sourceEncrypted) => {
    const { mx } = makeUiRoom();
    vi.stubGlobal('window', { crypto: globalThis.crypto, atob, btoa });
    const plain = new File(['image!!!'], 'photo.png', { type: 'image/png' });
    const old = await encryptFile(plain);
    const oldDescriptor = { ...old.encInfo, url: origin };
    const upload = vi.spyOn(mx, 'uploadContent').mockResolvedValue({ content_uri: uploaded });
    vi.mocked(downloadCachedAttachment).mockImplementation(async (_mx, source) =>
      source.encryptedFile
        ? decryptFile(await old.file.arrayBuffer(), 'image/png', source.encryptedFile)
        : plain
    );
    const result = await forwardMedia(
      mx,
      sourceEncrypted ? { ...plainSource, file: oldDescriptor } : plainSource,
      {
        sourceEncrypted,
        targetEncrypted: true,
        uploadLimit: 16,
        beforeUpload: vi.fn(),
      }
    );
    expect(result).toEqual({
      file: {
        url: uploaded,
        key: expect.any(Object),
        iv: expect.any(String),
        hashes: expect.any(Object),
        v: 'v2',
      },
    });
    const descriptor = (result as { file: IEncryptedFile }).file;
    expect(descriptor.key.k).not.toBe(oldDescriptor.key.k);
    expect(descriptor.iv).not.toBe(oldDescriptor.iv);
    expect(descriptor.hashes).not.toEqual(oldDescriptor.hashes);
    expect(downloadCachedAttachment).toHaveBeenCalledWith(
      mx,
      expect.objectContaining({
        mxcUri: origin,
        encryptedFile: sourceEncrypted ? oldDescriptor : undefined,
      }),
      expect.objectContaining({ maxBytes: 16 })
    );
    const file = upload.mock.calls[0]?.[0] as File;
    expect(file.type).toBe('application/octet-stream');
    expect(upload.mock.calls[0]?.[1]?.includeFilename).toBe(false);
    expect(
      await (await decryptFile(await file.arrayBuffer(), 'image/png', descriptor)).text()
    ).toBe('image!!!');
  }
);

it('blocks encrypted media before download and checks the actual byte count for an upload', async () => {
  const { mx } = makeUiRoom();
  await expect(forwardMedia(mx, plainSource, { ...reuse, sourceEncrypted: true })).rejects.toThrow(
    'encrypted_to_plaintext'
  );
  await expect(forwardMedia(mx, { ...plainSource, file: {} }, reuse)).rejects.toThrow(
    'encrypted_to_plaintext'
  );
  expect(downloadCachedAttachment).not.toHaveBeenCalled();
  vi.mocked(downloadCachedAttachment).mockResolvedValue(new Blob(['longer than claimed']));
  const upload = vi.spyOn(mx, 'uploadContent');
  await expect(
    forwardMedia(mx, plainSource, { ...reuse, targetEncrypted: true, uploadLimit: 8 })
  ).rejects.toThrow('mediaTooLarge');
  expect(upload).not.toHaveBeenCalled();
});
