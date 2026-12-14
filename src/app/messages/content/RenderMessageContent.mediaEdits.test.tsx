// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EventType, MatrixEvent, MsgType, RelationType, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { loadedImage } from './__tests__/imageFixtures';
import { RenderMessageContent } from './RenderMessageContent';
import { HeicDecodeError, loadImageOriginal } from './imageOriginal';

vi.mock('./ImageGallery', () => ({ ImageGallery: () => <div data-testid="viewer" /> }));
vi.mock('./imageOriginal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./imageOriginal')>()),
  loadImageOriginal: vi.fn(),
}));

const mx = { getUserId: () => '@me:example.org' } as MatrixClient;
const original = {
  msgtype: MsgType.Image,
  filename: 'scan.png',
  body: 'scan.png',
  url: 'mxc://example.org/scan',
  info: { mimetype: 'image/png' },
};
const file = {
  msgtype: MsgType.File,
  filename: 'scan.bin',
  body: 'scan.bin',
  url: original.url,
  info: { mimetype: 'application/octet-stream' },
};

type MediaContent = Record<string, unknown> & { msgtype: MsgType };

const picture = (
  content: MediaContent,
  props: Partial<React.ComponentProps<typeof RenderMessageContent>> = {}
) => (
  <MatrixClientProvider value={mx}>
    <ClientConfigProvider value={{}}>
      <RenderMessageContent
        displayName="Author"
        msgType={content.msgtype}
        eventType={EventType.RoomMessage}
        ts={1}
        getContent={(() => content) as never}
        htmlReactParserOptions={{}}
        linkifyOpts={{}}
        edited
        {...props}
      />
    </ClientConfigProvider>
  </MatrixClientProvider>
);

const mediaEvent = (content: MediaContent, event_id = '$media', type = EventType.RoomMessage) =>
  new MatrixEvent({
    type,
    event_id,
    room_id: '!room:example.org',
    sender: '@me:example.org',
    content,
  });

const applyEdit = (event: MatrixEvent, content: MediaContent, id: string) =>
  event.makeReplaced(
    mediaEvent(
      {
        msgtype: content.msgtype,
        body: `* ${String(content.body)}`,
        'm.new_content': content,
        'm.relates_to': { rel_type: RelationType.Replace, event_id: event.getId() },
      },
      id
    )
  );

const pictureEvent = (event: MatrixEvent, passive = false) =>
  picture(event.getContent<MediaContent>(), {
    mEvent: event,
    getContent: <T,>() => event.getContent() as T,
    edited: event.replacingEvent() !== null,
    mediaAutoLoad: true,
    passive,
  });

beforeEach(() => {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override revokeObjectURL = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each([original, file])(
  'shows an ignored Find suffix for a captionless edited $msgtype',
  (content) => {
    render(picture(content));
    expect(
      screen.getByText('(edited)').closest('[data-find-ignore]')?.getAttribute('data-find-ignore')
    ).toBe('true');
  }
);

it.each([{ pendingSend: true }, { failedSend: true, pendingSend: true }])(
  'renders state and edit suffixes exactly once, with or without a caption (%j)',
  (state) => {
    const { rerender } = render(picture(file, state));
    const indicator = state.failedSend ? 'Message failed to send' : 'Message sending';
    expect(screen.getByRole('status', { name: indicator })).toBeDefined();
    expect(screen.getByText('(edited)')).toBeDefined();
    rerender(picture({ ...file, body: 'A real caption' }, state));
    expect(screen.getByRole('status', { name: indicator })).toBeDefined();
    expect(screen.getByText('(edited)')).toBeDefined();
    expect(screen.getByText('A real caption')).toBeDefined();
  }
);

const encryptedFile = (iv: string) => ({
  url: 'mxc://example.org/encrypted',
  iv,
  v: 'v2',
  key: { alg: 'A256CTR', kty: 'oct', k: 'key', key_ops: ['encrypt', 'decrypt'] },
  hashes: { sha256: 'hash' },
});

const spoilerImage = {
  ...original,
  url: undefined,
  file: encryptedFile('old'),
  [MEDIA_SPOILER_PROPERTY]: true,
};

const revealAndOpenImage = async () => {
  const image = await screen.findByRole('img', { name: original.filename });
  fireEvent.load(image);
  fireEvent.click(screen.getByRole('button', { name: 'Spoiler' }));
  fireEvent.click(image);
  expect(screen.queryByRole('button', { name: 'Spoiler' })).toBeNull();
  expect(screen.getByTestId('viewer')).toBeDefined();
  return image;
};

it('keeps the image viewer and revealed spoiler mounted when an applied edit changes only the caption', async () => {
  vi.mocked(loadImageOriginal).mockResolvedValueOnce(loadedImage('blob:old'));
  const event = mediaEvent({ ...spoilerImage, body: 'Old caption' });
  const { rerender } = render(pictureEvent(event));
  const image = await revealAndOpenImage();
  expect(screen.getByText('Old caption')).toBeDefined();

  applyEdit(event, { ...spoilerImage, body: 'New caption' }, '$caption-edit');
  rerender(pictureEvent(event));
  expect(screen.getByText('New caption')).toBeDefined();
  expect(screen.queryByText('Old caption')).toBeNull();
  expect(screen.getByTestId('viewer')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Spoiler' })).toBeNull();
  expect(screen.getByRole('img', { name: original.filename })).toBe(image);
  expect(loadImageOriginal).toHaveBeenCalledOnce();
});

it('keeps the spoiler in an edited image caption out of passive previews', () => {
  const event = mediaEvent({ ...original, body: 'A plain caption' });
  const { rerender } = render(pictureEvent(event, true));
  expect(screen.getByText('A plain caption')).toBeDefined();

  applyEdit(
    event,
    {
      ...original,
      body: 'Ending: ||the comet returns||',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>Ending: <span data-mx-spoiler>the comet returns</span></p>',
    },
    '$caption-edit'
  );
  rerender(pictureEvent(event, true));
  expect(screen.queryByText(/the comet returns/)).toBeNull();
  expect(screen.getByText('Image')).toBeDefined();
  expect(screen.queryByRole('button')).toBeNull();
});

it('resets the image viewer and spoiler and cleans up when the encrypted attachment changes', async () => {
  vi.mocked(loadImageOriginal)
    .mockResolvedValueOnce(loadedImage('blob:old'))
    .mockResolvedValueOnce(loadedImage('blob:new'));
  const event = mediaEvent(spoilerImage);
  const { rerender } = render(pictureEvent(event));
  await revealAndOpenImage();

  // The MXC is unchanged, but a different IV identifies new encrypted attachment bytes.
  applyEdit(event, { ...spoilerImage, file: encryptedFile('new') }, '$attachment-edit');
  rerender(pictureEvent(event));
  expect(screen.queryByTestId('viewer')).toBeNull();
  expect(await screen.findByRole('button', { name: 'Spoiler' })).toBeDefined();
  expect(screen.getByRole('img', { name: original.filename }).getAttribute('src')).toBe('blob:new');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:old');
});

it('leaves sticker touch holds to the message row', async () => {
  vi.mocked(loadImageOriginal).mockResolvedValueOnce(loadedImage('blob:sticker'));
  const sticker = { ...spoilerImage, [MEDIA_SPOILER_PROPERTY]: false };
  render(
    picture(sticker, {
      mEvent: mediaEvent(sticker, '$sticker', EventType.Sticker),
      eventType: EventType.Sticker,
      mediaAutoLoad: true,
    })
  );
  const image = await screen.findByRole('img', { name: original.filename });
  fireEvent.load(image);
  expect(image.closest('[data-photo-preview]')).toBeNull();
  expect(screen.queryByRole('button', { name: `Copy Link: ${original.filename}` })).toBeNull();
});

it('keeps real actions on an unloaded grouped video without a file card', () => {
  const video = {
    ...original,
    msgtype: MsgType.Video,
    filename: 'clip.mp4',
    body: 'clip.mp4',
    info: { mimetype: 'video/mp4' },
  };
  render(
    picture(video, { mEvent: mediaEvent(video), groupedAttachment: true, mediaAutoLoad: false })
  );
  expect(screen.getByRole('button', { name: 'Watch' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Copy Link: clip.mp4' })).toBeDefined();
  expect(screen.getAllByRole('button', { name: 'Download clip.mp4' })).toHaveLength(1);
});

it('preserves the PDF opener for caption edits and remounts it for a replacement PDF', () => {
  vi.stubGlobal('navigator', { pdfViewerEnabled: true });
  const pdf = {
    ...file,
    filename: 'scan.pdf',
    body: 'scan.pdf',
    url: undefined,
    file: encryptedFile('old'),
    info: { mimetype: 'application/pdf' },
  };
  const event = mediaEvent(pdf);
  const { rerender } = render(pictureEvent(event));
  const opener = () => screen.getByRole('button', { name: 'Open scan.pdf' });
  const before = opener();

  const captioned = { ...pdf, body: 'New caption' };
  applyEdit(event, captioned, '$caption-edit');
  rerender(pictureEvent(event));
  expect(screen.getByText('New caption')).toBeDefined();
  expect(opener()).toBe(before);

  applyEdit(event, { ...captioned, file: encryptedFile('new') }, '$attachment-edit');
  rerender(pictureEvent(event));
  expect(opener()).not.toBe(before);
});

it('tries the new revision after an earlier HEIC decode failure had switched MImage to a file', async () => {
  vi.mocked(loadImageOriginal)
    .mockRejectedValueOnce(new HeicDecodeError('Cannot decode old attachment', new Blob(['old'])))
    .mockResolvedValueOnce(loadedImage('blob:replacement'));
  const first = {
    ...original,
    filename: 'scan.heic',
    body: 'scan.heic',
    url: undefined,
    file: encryptedFile('old'),
    info: { mimetype: 'image/heic' },
  };
  const { rerender } = render(picture(first, { mediaAutoLoad: true }));
  expect(await screen.findByRole('button', { name: /download scan.heic/i })).toBeDefined();
  rerender(picture({ ...first, file: encryptedFile('new') }, { mediaAutoLoad: true }));
  expect((await screen.findByRole('img', { name: 'scan.heic' })).getAttribute('src')).toBe(
    'blob:replacement'
  );
  expect(screen.queryByRole('button', { name: /download scan.heic/i })).toBeNull();
});
