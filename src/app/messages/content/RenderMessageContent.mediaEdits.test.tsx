// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EventType, MsgType, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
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

const picture = (
  content: Record<string, unknown> & { msgtype: MsgType },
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

it('keeps an open viewer and revealed spoiler for caption edits, but resets both and cleans up on replacement', async () => {
  vi.mocked(loadImageOriginal)
    .mockResolvedValueOnce({ src: 'blob:old' })
    .mockResolvedValueOnce({ src: 'blob:new' });
  const first = {
    ...original,
    url: undefined,
    file: encryptedFile('old'),
    [MEDIA_SPOILER_PROPERTY]: true,
  };
  const { rerender } = render(picture(first, { mediaAutoLoad: true }));
  const image = await screen.findByRole('img', { name: original.filename });
  fireEvent.load(image);
  fireEvent.click(screen.getByRole('button', { name: 'Spoiler' }));
  fireEvent.click(image);
  expect(screen.queryByRole('button', { name: 'Spoiler' })).toBeNull();
  expect(screen.getByTestId('viewer')).toBeDefined();

  rerender(picture({ ...first, body: 'New caption' }, { mediaAutoLoad: true, ts: 2 }));
  expect(screen.getByTestId('viewer')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Spoiler' })).toBeNull();
  expect(screen.getByRole('img', { name: original.filename })).toBe(image);
  expect(loadImageOriginal).toHaveBeenCalledOnce();

  // The MXC is unchanged, but a different IV identifies new encrypted attachment bytes.
  rerender(
    picture(
      { ...first, file: encryptedFile('new'), body: 'New caption' },
      { mediaAutoLoad: true, ts: 3 }
    )
  );
  expect(screen.queryByTestId('viewer')).toBeNull();
  expect(await screen.findByRole('button', { name: 'Spoiler' })).toBeDefined();
  expect(screen.getByRole('img', { name: original.filename }).getAttribute('src')).toBe('blob:new');
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:old');
});

it('tries the new revision after an earlier HEIC decode failure had switched MImage to a file', async () => {
  vi.mocked(loadImageOriginal)
    .mockRejectedValueOnce(new HeicDecodeError('Cannot decode old attachment'))
    .mockResolvedValueOnce({ src: 'blob:replacement' });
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
