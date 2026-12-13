import parse from 'html-react-parser';
import {
  ClientEvent,
  MatrixEvent,
  SyncState,
  type IContent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { INLINE_MEDIA_CONTENT_KEY, readInlineMedia } from '../../matrix/protocol/inlineMedia';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { loadedImage } from '../content/__tests__/imageFixtures';
import type { loadImageOriginal } from '../content/imageOriginal';
import { ImageOverlay } from '../content/ImageOverlay';
import { RenderMessageContent } from '../content/RenderMessageContent';
import { InlineMediaContext } from './InlineImage';
import { clearInlineImageSizeCache, getInlineImageSize } from './inlineImageSizeCache';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from './react-custom-html-parser';

const mocks = vi.hoisted(() => ({
  loadImageOriginal: vi.fn<typeof loadImageOriginal>(),
  hydrateCachedLongText: vi.fn(),
}));
vi.mock('../content/imageOriginal', () => ({ loadImageOriginal: mocks.loadImageOriginal }));
vi.mock('../../event-store/cache/attachmentRepository', () => ({
  hydrateCachedLongText: mocks.hydrateCachedLongText,
}));
vi.mock('../../rich-text/CustomHtml.css', () => ({
  InlineImage: 'InlineImage',
  InlineImageButton: 'InlineImageButton',
  InlineImageLoading: 'InlineImageLoading',
  InlineImagePlaceholderWrap: 'InlineImagePlaceholderWrap',
  EmoticonBase: 'EmoticonBase',
  Emoticon: () => 'Emoticon',
  Paragraph: 'Paragraph',
  MarginSpaced: 'MarginSpaced',
}));
vi.mock('../../rich-text/matrixMath.css', () => ({ MathInline: 'MathInline' }));
vi.mock('../../rich-text/Footnote.css', () => ({}));
vi.mock('../../rich-text/ScrollableTable.css', () => ({}));
vi.mock('./HtmlBlocks.css', () => ({}));
vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({}));
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: () => null }));

const plainHttpUrl = 'https://matrix.example/_matrix/client/v1/media/download/example/chart';
const mx = {
  mxcUrlToHttp: () => plainHttpUrl,
  getHomeserverUrl: () => 'https://matrix.example',
  getAccessToken: () => 'token',
  getUserId: () => '@reader:matrix.example',
} as unknown as MatrixClient;

const enc = (url: string, iv = 'iv-1', sha256 = 'h-1') => ({
  url,
  v: 'v2',
  key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: `k-${iv}`, ext: true },
  iv,
  hashes: { sha256 },
  mimetype: 'image/png',
  size: 512,
});
const makeEvent = (id: string, ts: number, content: IContent) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: '!r:ex',
    event_id: id,
    sender: '@mindroom_helper:matrix.example',
    origin_server_ts: ts,
    content,
  });
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe('encrypted inline message images', () => {
  let renderer: ReactTestRenderer | undefined;
  let revokeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.loadImageOriginal.mockReset();
    mocks.hydrateCachedLongText.mockReset();
    revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    clearInlineImageSizeCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderMsg = (mEvent: MatrixEvent, content: IContent, hydrateLongText = false) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{}}>
        <RenderMessageContent
          mEvent={mEvent}
          displayName="Helper"
          msgType="m.text"
          ts={mEvent.getTs()}
          getContent={(() => content) as never}
          urlPreview={false}
          hydrateLongText={hydrateLongText}
          htmlReactParserOptions={getReactCustomHtmlParser(mx, '!r:ex', {
            linkifyOpts: LINKIFY_OPTS,
          })}
          linkifyOpts={LINKIFY_OPTS}
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );

  it('reserves space while decrypting, remembers the size, reuses the blob in the viewer, and revokes on unmount', async () => {
    mocks.loadImageOriginal.mockResolvedValueOnce(loadedImage('blob:decrypted-1'));
    const entries = readInlineMedia({ 'mxc://ex/chart': enc('mxc://ex/chart') })!;
    const owner = {
      roomId: '!r:ex',
      eventId: '$e1',
      revisionTs: 10,
      revisionId: '',
      redacted: false,
    };
    const options = getReactCustomHtmlParser(mx, '!r:ex', { linkifyOpts: LINKIFY_OPTS });

    const mountImage = () => {
      act(() => {
        renderer = create(
          <InlineMediaContext value={{ entries, owner }}>
            <div>{parse('<p><img src="mxc://ex/chart" alt="Revenue chart"></p>', options)}</div>
          </InlineMediaContext>
        );
      });
      return renderer!.root
        .findByProps({ className: 'InlineImagePlaceholderWrap' })
        .findByProps({ 'aria-hidden': 'true' });
    };
    const placeholder = mountImage();
    expect(placeholder.props.style).toEqual({ width: '24rem', aspectRatio: '4 / 3' });
    expect(placeholder.props.className).toContain('InlineImageLoading');
    expect(mocks.loadImageOriginal).toHaveBeenCalledExactlyOnceWith(
      mx,
      expect.objectContaining({ url: 'mxc://ex/chart', mimeType: 'image/png', owner })
    );
    await flush();

    const image = renderer!.root.findByType('img');
    expect(image.props).toMatchObject({
      src: 'blob:decrypted-1',
      alt: 'Revenue chart',
      className: 'InlineImage InlineImageLoading',
    });
    act(() => {
      image.props.onLoad({ currentTarget: { naturalWidth: 600, naturalHeight: 400 } });
    });
    expect(image.props.className).toBe('InlineImage');
    expect(getInlineImageSize(mx, 'enc:mxc://ex/chart|h-1')).toEqual({
      width: 600,
      height: 400,
    });

    act(() => {
      renderer!.root
        .findByType('button')
        .props.onClick({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    });
    expect(renderer!.root.findByType(ImageOverlay).props).toMatchObject({
      src: 'blob:decrypted-1',
      alt: 'Revenue chart',
    });

    act(() => {
      renderer!.root.findByType('img').props.onError({});
    });
    expect(renderer!.root.findAllByType('img')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('Revenue chart');

    act(() => renderer!.unmount());
    renderer = undefined;
    expect(revokeSpy).toHaveBeenCalledWith('blob:decrypted-1');

    mocks.loadImageOriginal.mockResolvedValueOnce(loadedImage('blob:decrypted-2'));
    const remounted = mountImage();
    const rememberedStyle = { width: 'min(600px, calc(24rem * 1.5))', aspectRatio: '600 / 400' };
    expect(remounted.props.style).toEqual(rememberedStyle);
    expect(remounted.props.className).not.toContain('InlineImageLoading');
    await flush();
    expect(mocks.loadImageOriginal).toHaveBeenCalledTimes(2);
    expect(renderer!.root.findByType('img').props).toMatchObject({
      src: 'blob:decrypted-2',
      style: rememberedStyle,
    });
  });

  it('shows alt text with no plaintext fetch for mismatched, bad, emoticon, or failed entries, and retries on sync recovery', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const listeners: Array<(state: SyncState, prev: SyncState | null) => void> = [];
    const syncMx = {
      ...mx,
      on: (event: ClientEvent, fn: (state: SyncState, prev: SyncState | null) => void) => {
        if (event === ClientEvent.Sync) listeners.push(fn);
      },
    } as unknown as MatrixClient;
    mocks.loadImageOriginal
      .mockRejectedValueOnce(new Error('Temporary network error'))
      .mockResolvedValueOnce(loadedImage('blob:recovered'));

    const entries = readInlineMedia({
      'mxc://ex/mismatch': enc('mxc://ex/other'),
      'mxc://ex/bad': { v: 'v1', url: 'mxc://ex/bad' },
      'mxc://ex/emo': { v: 'v1', url: 'mxc://ex/emo' },
      'mxc://ex/retry': enc('mxc://ex/retry'),
    })!;
    const options = getReactCustomHtmlParser(syncMx, '!r:ex', { linkifyOpts: LINKIFY_OPTS });

    act(() => {
      renderer = create(
        <InlineMediaContext value={{ entries }}>
          <div>
            {parse(
              '<img src="mxc://ex/mismatch" alt="Mismatch">' +
                '<img src="mxc://ex/bad" alt="Bad">' +
                '<img src="mxc://ex/emo" data-mx-emoticon alt=":bad-emo:">' +
                '<img src="mxc://ex/retry" alt="Retry">',
              options
            )}
          </div>
        </InlineMediaContext>
      );
    });
    await flush();

    expect(mocks.loadImageOriginal).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(renderer!.root.findAllByType('img')).toHaveLength(0);
    const json = JSON.stringify(renderer!.toJSON());
    for (const alt of ['Mismatch', 'Bad', ':bad-emo:', 'Retry']) {
      expect(json).toContain(alt);
    }

    act(() => {
      listeners.forEach((fn) => fn(SyncState.Syncing, SyncState.Reconnecting));
    });
    await flush();

    expect(mocks.loadImageOriginal).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(renderer!.root.findByType('img').props).toMatchObject({
      src: 'blob:recovered',
      alt: 'Retry',
    });
  });

  it('respects mxcImages=false and preserves linked encrypted images', async () => {
    const entries = readInlineMedia({ 'mxc://ex/link': enc('mxc://ex/link') })!;
    const blockedOpts = getReactCustomHtmlParser(mx, '!r:ex', {
      linkifyOpts: LINKIFY_OPTS,
      mxcImages: false,
    });
    act(() => {
      renderer = create(
        <InlineMediaContext value={{ entries }}>
          <div>{parse('<img src="mxc://ex/link" alt="Blocked">', blockedOpts)}</div>
        </InlineMediaContext>
      );
    });
    await flush();
    expect(mocks.loadImageOriginal).not.toHaveBeenCalled();

    const plainOpts = getReactCustomHtmlParser(mx, '!r:ex', { linkifyOpts: LINKIFY_OPTS });
    mocks.loadImageOriginal.mockResolvedValueOnce(loadedImage('blob:linked-1'));
    act(() => {
      renderer!.update(
        <InlineMediaContext value={{ entries }}>
          <div>
            {parse(
              '<a href="https://example.org/doc"><img src="mxc://ex/link" alt="Linked"></a>',
              plainOpts
            )}
          </div>
        </InlineMediaContext>
      );
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain('Linked');
    await flush();
    expect(renderer!.root.findByType('a').findByType('img').props.src).toBe('blob:linked-1');
    expect(renderer!.root.findAllByType('button')).toHaveLength(0);
  });

  it('uses edit revision and hydrated v2 long-text sidecar maps and revokes replaced blobs', async () => {
    mocks.loadImageOriginal
      .mockResolvedValueOnce(loadedImage('blob:rev-1'))
      .mockResolvedValueOnce(loadedImage('blob:rev-2'))
      .mockResolvedValueOnce(loadedImage('blob:sidecar'));

    const root = makeEvent('$m1', 100, {
      msgtype: 'm.text',
      body: '![v1](mxc://ex/v1)',
      format: 'org.matrix.custom.html',
      formatted_body: '<p><img src="mxc://ex/v1" alt="v1"></p>',
      [INLINE_MEDIA_CONTENT_KEY]: { 'mxc://ex/v1': enc('mxc://ex/v1', 'iv-1', 'h-1') },
    });
    const edit = makeEvent('$e1', 200, {
      msgtype: 'm.text',
      body: '* ![v2](mxc://ex/v2)',
      'm.relates_to': { rel_type: 'm.replace', event_id: '$m1' },
      'm.new_content': {
        msgtype: 'm.text',
        body: '![v2](mxc://ex/v2)',
        format: 'org.matrix.custom.html',
        formatted_body: '<p><img src="mxc://ex/v2" alt="v2"></p>',
        [INLINE_MEDIA_CONTENT_KEY]: { 'mxc://ex/v2': enc('mxc://ex/v2', 'iv-2', 'h-2') },
      },
    });

    act(() => {
      renderer = create(renderMsg(root, getLatestMessageContent(root, undefined)));
    });
    await flush();
    expect(renderer!.root.findByType('img').props.src).toBe('blob:rev-1');

    root.makeReplaced(edit);
    act(() => {
      renderer!.update(renderMsg(root, getLatestMessageContent(root, edit)));
    });
    await flush();
    expect(revokeSpy).toHaveBeenCalledWith('blob:rev-1');
    expect(renderer!.root.findByType('img').props.src).toBe('blob:rev-2');

    mocks.hydrateCachedLongText.mockResolvedValueOnce({
      msgtype: 'm.text',
      body: 'Full ![diagram](mxc://ex/sc)',
      format: 'org.matrix.custom.html',
      formatted_body: '<p><img src="mxc://ex/sc" alt="diagram"></p>',
      [INLINE_MEDIA_CONTENT_KEY]: { 'mxc://ex/sc': enc('mxc://ex/sc', 'iv-sc', 'h-sc') },
    });
    const preview: IContent = {
      msgtype: 'm.text',
      body: 'Preview...',
      file: enc('mxc://ex/sc-json', 'iv-json', 'h-json'),
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    };
    act(() => {
      renderer!.update(renderMsg(makeEvent('$l1', 300, preview), preview, true));
    });
    await flush();
    await flush();
    expect(renderer!.root.findByType('img').props).toMatchObject({
      src: 'blob:sidecar',
      alt: 'diagram',
    });
  });

  it('does not inherit io.mindroom.inline_media across edits via getEditedEvent', async () => {
    const root = makeEvent('$m2', 100, { msgtype: 'm.text', body: 'initial' });
    const makeEdit = (id: string, ts: number, extra: IContent = {}) =>
      makeEvent(id, ts, {
        msgtype: 'm.text',
        body: '* ![Secret](mxc://ex/secret)',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$m2' },
        'm.new_content': {
          msgtype: 'm.text',
          body: '![Secret](mxc://ex/secret)',
          format: 'org.matrix.custom.html',
          formatted_body: '<p><img src="mxc://ex/secret" alt="Secret"></p>',
          ...extra,
        },
      });
    const edits = [
      makeEdit('$e2-1', 200, {
        [INLINE_MEDIA_CONTENT_KEY]: { 'mxc://ex/secret': enc('mxc://ex/secret') },
      }),
      makeEdit('$e2-2', 300),
    ];
    const timeline = {
      relations: { getChildEventsForEvent: () => ({ getRelations: () => edits }) },
    } as never;

    const latest = getLatestMessageContent(root, getEditedEvent('$m2', root, timeline));
    expect(latest[INLINE_MEDIA_CONTENT_KEY]).toBeUndefined();

    act(() => {
      renderer = create(renderMsg(root, latest));
    });
    await flush();
    expect(mocks.loadImageOriginal).not.toHaveBeenCalled();
  });
});
