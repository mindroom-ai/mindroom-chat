import {
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markClientClosed } from '../../matrix/client/closeClient';
import { MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { THREAD_FORK_KEY } from '../../matrix/protocol/threadFork';
import {
  getFileMsgContent,
  getImageMsgContent,
  MEDIA_SPOILER_PROPERTY,
} from '../../matrix/send/msgContent';
import { createRoomUploadItems } from '../../matrix/send/roomInputUploadPreparation';
import type { TUploadItem } from '../../matrix/state/upload';
import {
  MediaEditError,
  applyCaptionToMediaContent,
  assertMediaEditEncryptionSafe,
  buildCaptionOnlyMediaContent,
  buildMediaEditEnvelope,
  getMediaFilename,
  uploadReplacementMedia,
} from './mediaEdit';
import { mediaEditStrings } from './strings';

const mxc = 'mxc://example.org/attachment';
const roomId = '!room:example.org';
const media = { msgtype: MsgType.Image as const, body: 'lake.jpg', url: mxc };

it('uses the legacy body as filename, and keeps only safe media and fork fields', () => {
  const fork = { thread_id: '$source', event_id: '$parent' };
  const info = { mimetype: 'image/jpeg' };
  const latest = {
    ...media,
    file: { url: mxc, iv: 'iv' },
    info,
    'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' },
    'io.mindroom.submission': { id: 'send' },
    [MEDIA_SPOILER_PROPERTY]: true,
    [THREAD_FORK_KEY]: { event_id: '$wrong' },
  };
  const content = buildCaptionOnlyMediaContent(
    latest,
    { [THREAD_FORK_KEY]: fork },
    { plain: 'New caption' }
  );
  expect(content).toEqual({
    msgtype: MsgType.Image,
    filename: 'lake.jpg',
    body: 'New caption',
    file: latest.file,
    info,
    [MEDIA_SPOILER_PROPERTY]: true,
    [THREAD_FORK_KEY]: fork,
    'm.mentions': {},
  });
  expect(content.info).not.toBe(info);
  expect(getMediaFilename({ filename: '', body: '' })).toBe(mediaEditStrings.defaultFilename);
  expect(getMediaFilename({ filename: 'real.png', body: 'Caption' })).toBe('real.png');
  expect(() =>
    buildCaptionOnlyMediaContent({ ...media, url: 'https://example.org/file' }, {}, { plain: '' })
  ).toThrow(mediaEditStrings.invalidSource);
});

it('includes rich HTML and mentions only for a caption, retaining caption HTML on attachment-only edits', () => {
  const latest = { ...media, filename: 'lake.jpg', body: 'Before' };
  const mentions = { user_ids: ['@ada:example.org'], room: true };
  const rich = { plain: 'After', html: '<strong>After</strong>', mentions };
  expect(buildCaptionOnlyMediaContent(latest, {}, rich)).toMatchObject({
    body: rich.plain,
    format: 'org.matrix.custom.html',
    formatted_body: rich.html,
    'm.mentions': mentions,
  });
  const plain = { plain: 'After', html: '<p>After</p>' };
  expect(buildCaptionOnlyMediaContent(latest, {}, plain)).not.toHaveProperty('formatted_body');
  expect(
    applyCaptionToMediaContent(media, 'replacement.jpg', { ...plain, preserveHtml: true }, {})
  ).toMatchObject({
    body: 'After',
    formatted_body: '<p>After</p>',
  });
  for (const body of ['', ' \n ', ' lake.jpg ']) {
    expect(buildCaptionOnlyMediaContent(latest, {}, { ...rich, plain: body })).toEqual({
      ...media,
      filename: 'lake.jpg',
      'm.mentions': {},
    });
  }
});

it('always targets the original event and rejects envelopes that exceed the UTF-8 limit', () => {
  const target = new MatrixEvent({
    event_id: '$original',
    type: EventType.RoomMessage,
    content: media,
  });
  const newContent = buildCaptionOnlyMediaContent(media, {}, { plain: 'After' });
  const envelope = buildMediaEditEnvelope(target, newContent);
  expect(envelope).toEqual({
    ...newContent,
    body: '* After',
    'm.new_content': newContent,
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$original' },
  });
  target.makeReplaced(
    new MatrixEvent({ event_id: '$firstEdit', type: EventType.RoomMessage, content: envelope })
  );
  expect(buildMediaEditEnvelope(target, { ...newContent, body: 'Again' })['m.relates_to']).toEqual(
    envelope['m.relates_to']
  );
  // This would fit if limited by character count instead of UTF-8 bytes.
  expect(() =>
    buildMediaEditEnvelope(target, {
      ...newContent,
      body: '猫'.repeat(Math.floor(MAX_EVENT_CONTENT_BYTES / 4)),
    })
  ).toThrow(mediaEditStrings.captionTooLong);
});

it('keeps existing user and room mentions without notifying them on an attachment-only edit', () => {
  const mentions = { user_ids: ['@ada:example.org'], room: true };
  const previous = { ...media, body: 'For Ada and @room', 'm.mentions': mentions };
  const target = new MatrixEvent({ event_id: '$original', content: previous });
  const newContent = { ...previous, url: 'mxc://example.org/replacement' };
  const envelope = buildMediaEditEnvelope(target, newContent, previous);

  expect(envelope['m.new_content']).toEqual(newContent);
  expect(envelope['m.mentions']).toEqual({});
});

it('only notifies newly mentioned users and the newly mentioned room on a caption edit', () => {
  const ada = '@ada:example.org';
  const ben = '@ben:example.org';
  const previous = { ...media, body: 'For Ada', 'm.mentions': { user_ids: [ada] } };
  const target = new MatrixEvent({ event_id: '$original', content: previous });
  const newContent = buildCaptionOnlyMediaContent(media, previous, {
    plain: 'For Ada, Ben and @room',
    mentions: { user_ids: [ada, ben], room: true },
  });
  const envelope = buildMediaEditEnvelope(target, newContent, previous);

  expect(envelope['m.new_content']).toEqual(newContent);
  expect(envelope['m.mentions']).toEqual({ user_ids: [ben], room: true });
});

describe('media edit encryption guard', () => {
  const room = { roomId, hasEncryptionStateEvent: () => false } as Room;
  const target = new MatrixEvent({ type: EventType.RoomMessage, content: media });

  it.each(['encrypted', 'unavailable', 'unencrypted'])(
    'checks SDK crypto state when the room state is missing (%s)',
    async (status) => {
      const isEncryptionEnabledInRoom = vi.fn();
      if (status === 'unavailable')
        isEncryptionEnabledInRoom.mockRejectedValue(new Error('Crypto store unavailable'));
      else isEncryptionEnabledInRoom.mockResolvedValue(status === 'encrypted');
      const client = {
        getCrypto: () => ({ isEncryptionEnabledInRoom }),
      } as unknown as MatrixClient;

      const result = assertMediaEditEncryptionSafe(client, room, target, target, media);
      if (status === 'unencrypted') await expect(result).resolves.toBeUndefined();
      else {
        await expect(result).rejects.toBeInstanceOf(MediaEditError);
        await expect(result).rejects.toThrow(mediaEditStrings.encryptionUnavailable);
      }
      expect(isEncryptionEnabledInRoom).toHaveBeenCalledExactlyOnceWith(roomId);
    }
  );
});

vi.mock('../../matrix/send/roomInputUploadPreparation', () => ({ createRoomUploadItems: vi.fn() }));
vi.mock('../../matrix/send/msgContent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../matrix/send/msgContent')>();
  return {
    ...actual,
    getFileMsgContent: vi.fn(actual.getFileMsgContent),
    getImageMsgContent: vi.fn(async (_client: MatrixClient, item: TUploadItem, url: string) => ({
      ...actual.getFileMsgContent(item, url),
      msgtype: MsgType.Image,
      [actual.MEDIA_SPOILER_PROPERTY]: item.metadata.markedAsSpoiler,
    })),
  };
});

const setupUpload = (encrypted: boolean, type = 'application/pdf') => {
  const file = new File(['plain'], 'replacement', { type });
  const encryptedFile = new File(['ciphertext'], file.name, { type: 'application/octet-stream' });
  const encInfo = encrypted
    ? ({ iv: 'iv', hashes: { sha256: 'hash' }, v: 'v2' } as TUploadItem['encInfo'])
    : undefined;
  const prepared = { file: encrypted ? encryptedFile : file, originalFile: file, encInfo };
  const uploadContent = vi.fn().mockResolvedValue({ content_uri: mxc });
  const getCrypto = vi.fn();
  const client = { getCrypto, uploadContent } as unknown as MatrixClient;
  const hasEncryptionStateEvent = vi.fn(() => encrypted);
  const room = { roomId, hasEncryptionStateEvent } as unknown as Room;
  vi.mocked(createRoomUploadItems).mockImplementation(async (_files, _room, metadata) => [
    { ...prepared, metadata: metadata?.(file, 0) ?? { markedAsSpoiler: false } },
  ]);
  return {
    file,
    prepared,
    hasEncryptionStateEvent,
    client,
    getCrypto,
    uploadContent,
    upload: (signal?: AbortSignal, uploadLimit?: number) =>
      uploadReplacementMedia(client, room, file, { preserveSpoiler: true, signal, uploadLimit }),
  };
};

describe('replacement upload', () => {
  afterEach(() => vi.clearAllMocks());

  it('does not prepare an upload if already aborted', async () => {
    const { upload, uploadContent } = setupUpload(false);
    await expect(upload(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(createRoomUploadItems).not.toHaveBeenCalled();
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it.each(['encrypted', 'unavailable'])(
    'does not prepare or upload plaintext when SDK crypto state is %s',
    async (status) => {
      const { getCrypto, upload, uploadContent } = setupUpload(false);
      const isEncryptionEnabledInRoom = vi.fn();
      if (status === 'encrypted') isEncryptionEnabledInRoom.mockResolvedValue(true);
      else isEncryptionEnabledInRoom.mockRejectedValue(new Error('Crypto store unavailable'));
      getCrypto.mockReturnValue({ isEncryptionEnabledInRoom });

      const result = upload();
      await expect(result).rejects.toBeInstanceOf(MediaEditError);
      await expect(result).rejects.toThrow(mediaEditStrings.encryptionUnavailable);
      expect(isEncryptionEnabledInRoom).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(createRoomUploadItems).not.toHaveBeenCalled();
      expect(uploadContent).not.toHaveBeenCalled();
    }
  );

  it('does not prepare a replacement if room encryption changes during the SDK crypto check', async () => {
    const { getCrypto, hasEncryptionStateEvent, upload, uploadContent } = setupUpload(false);
    getCrypto.mockReturnValue({
      isEncryptionEnabledInRoom: async () => {
        hasEncryptionStateEvent.mockReturnValue(true);
        return false;
      },
    });

    await expect(upload()).rejects.toThrow(mediaEditStrings.encryptionFailed);
    expect(createRoomUploadItems).not.toHaveBeenCalled();
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it('does not prepare a replacement if the client closes during the SDK crypto check', async () => {
    const { client, getCrypto, upload, uploadContent } = setupUpload(false);
    getCrypto.mockReturnValue({
      isEncryptionEnabledInRoom: async () => {
        markClientClosed(client);
        return false;
      },
    });

    await expect(upload()).rejects.toMatchObject({ name: 'AbortError' });
    expect(createRoomUploadItems).not.toHaveBeenCalled();
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it('rejects an oversized replacement before encryption or upload', async () => {
    const { upload, uploadContent } = setupUpload(true);
    const result = upload(undefined, 0);
    await expect(result).rejects.toBeInstanceOf(MediaEditError);
    await expect(result).rejects.toThrow('File exceeds the server upload limit (0.0 KB).');
    expect(createRoomUploadItems).not.toHaveBeenCalled();
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it('does not start uploading when aborted during preparation', async () => {
    const { prepared, upload, uploadContent } = setupUpload(true);
    const controller = new AbortController();
    let finishPreparation!: (items: TUploadItem[]) => void;
    vi.mocked(createRoomUploadItems).mockReturnValueOnce(
      new Promise((resolve) => {
        finishPreparation = resolve;
      })
    );

    const result = upload(controller.signal);
    expect(createRoomUploadItems).toHaveBeenCalledOnce();
    controller.abort();
    finishPreparation([{ ...prepared, metadata: { markedAsSpoiler: false } }]);

    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it('does not build image content after an upload is aborted', async () => {
    const { upload, uploadContent } = setupUpload(false, 'image/png');
    const controller = new AbortController();
    uploadContent.mockImplementationOnce(async () => {
      controller.abort();
      return { content_uri: mxc };
    });

    await expect(upload(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(getImageMsgContent).not.toHaveBeenCalled();
  });

  it('does not build image content if encryption is enabled during the main upload', async () => {
    const { upload, uploadContent, hasEncryptionStateEvent } = setupUpload(false, 'image/png');
    uploadContent.mockImplementationOnce(async () => {
      hasEncryptionStateEvent.mockReturnValue(true);
      return { content_uri: mxc };
    });

    const result = upload();
    await expect(result).rejects.toBeInstanceOf(MediaEditError);
    await expect(result).rejects.toThrow(mediaEditStrings.encryptionFailed);
    expect(uploadContent).toHaveBeenCalledOnce();
    expect(getImageMsgContent).not.toHaveBeenCalled();
  });

  it('rejects image content if encryption changes while building it', async () => {
    const { upload, hasEncryptionStateEvent } = setupUpload(false, 'image/png');
    vi.mocked(getImageMsgContent).mockImplementationOnce(async () => {
      hasEncryptionStateEvent.mockReturnValue(true);
      return { msgtype: MsgType.Image, url: mxc };
    });

    const result = upload();
    await expect(result).rejects.toBeInstanceOf(MediaEditError);
    await expect(result).rejects.toThrow(mediaEditStrings.encryptionFailed);
    expect(getImageMsgContent).toHaveBeenCalledOnce();
  });

  it.each(['none', 'prepError', 'no encryption'])('aborts before upload on %s', async (failure) => {
    const { file, upload, uploadContent } = setupUpload(true);
    vi.mocked(createRoomUploadItems).mockResolvedValueOnce(
      failure === 'none'
        ? []
        : [
            {
              file,
              originalFile: file,
              encInfo: undefined,
              metadata: { markedAsSpoiler: false },
              ...(failure === 'prepError'
                ? { prepError: new Error('cannot encrypt') as TUploadItem['prepError'] }
                : {}),
            },
          ]
    );
    await expect(upload()).rejects.toThrow(
      failure === 'no encryption'
        ? mediaEditStrings.encryptionFailed
        : mediaEditStrings.preparationFailed
    );
    expect(uploadContent).not.toHaveBeenCalled();
  });

  it.each([undefined, 'https://example.org/invalid'])(
    'rejects missing or non-MXC upload response (%s) without fallback',
    async (uri) => {
      const { prepared, upload, uploadContent } = setupUpload(true);
      uploadContent.mockResolvedValueOnce({ content_uri: uri });
      await expect(upload()).rejects.toThrow();
      expect(uploadContent).toHaveBeenCalledExactlyOnceWith(
        prepared.file,
        expect.objectContaining({ includeFilename: false })
      );
    }
  );

  it('uploads only encrypted bytes without a filename or original MIME type', async () => {
    const { file, prepared, upload, uploadContent } = setupUpload(true);
    const content = await upload();
    expect(uploadContent).toHaveBeenCalledExactlyOnceWith(
      prepared.file,
      expect.objectContaining({
        name: undefined,
        includeFilename: false,
        type: 'application/octet-stream',
      })
    );
    expect(prepared.file).not.toBe(file);
    expect(content).toMatchObject({
      file: { url: mxc, iv: 'iv' },
      filename: file.name,
      msgtype: MsgType.File,
    });
    expect(content).not.toHaveProperty('url');
  });

  it.each([
    ['image/png', MsgType.Image, true],
    ['video/mp4', MsgType.File, undefined],
    ['', MsgType.File, undefined],
  ])('uses URL-only content and classifies %s strictly', async (mime, msgtype, spoiler) => {
    const { file, upload, uploadContent } = setupUpload(false, mime);
    const content = await upload();
    expect(uploadContent).toHaveBeenCalledExactlyOnceWith(
      file,
      expect.objectContaining({
        includeFilename: true,
        name: file.name,
        type: mime || 'application/octet-stream',
      })
    );
    expect(content).toMatchObject({ msgtype, url: mxc });
    expect(content[MEDIA_SPOILER_PROPERTY]).toBe(spoiler);
    expect(content).not.toHaveProperty('file');
  });

  it.each([
    [true, { url: mxc }],
    [true, { url: mxc, file: { url: mxc } }],
    [true, { file: { url: 'https://example.org/invalid' } }],
    [false, { file: { url: mxc } }],
    [false, { url: mxc, file: undefined }],
  ])('rejects malformed builder output (encrypted=%s, %j)', async (encrypted, source) => {
    const { upload, uploadContent } = setupUpload(encrypted);
    vi.mocked(getFileMsgContent).mockReturnValueOnce({ msgtype: MsgType.File, ...source });
    await expect(upload()).rejects.toThrow(mediaEditStrings.invalidUpload);
    expect(uploadContent).toHaveBeenCalledOnce();
  });
});
