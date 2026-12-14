import parse from 'html-react-parser';
import type { MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearFetchedAvatars } from '../../avatars/avatarMedia';
import * as dom from '../../lib/dom';
import { ImageOverlay } from '../content/ImageOverlay';
import { InlineImage } from './InlineImage';
import { clearInlineImageSizeCache, getInlineImageSize } from './inlineImageSizeCache';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from './react-custom-html-parser';

vi.mock('../../rich-text/CustomHtml.css', () => ({
  InlineImage: 'InlineImage',
  InlineImageButton: 'InlineImageButton',
  InlineImageLoading: 'InlineImageLoading',
  EmoticonBase: 'EmoticonBase',
  Emoticon: () => 'Emoticon',
}));
vi.mock('../../rich-text/matrixMath.css', () => ({ MathInline: 'MathInline' }));
vi.mock('../../rich-text/Footnote.css', () => ({}));
vi.mock('../../rich-text/ScrollableTable.css', () => ({}));
vi.mock('./HtmlBlocks.css', () => ({}));
vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({}));
// The parser owns opening and closing; the existing overlay owns the modal and viewer.
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: () => null }));

let renderer: ReactTestRenderer | undefined;
const url = 'https://matrix.example/_matrix/client/v1/media/download/example/chart';
const mx = {
  mxcUrlToHttp: () => url,
  getHomeserverUrl: () => 'https://matrix.example',
  getAccessToken: () => 'cap-token',
  getUserId: () => '@me:matrix.example',
} as unknown as MatrixClient;
const renderHtml = (html: string) => {
  const options = getReactCustomHtmlParser(mx, undefined, { linkifyOpts: LINKIFY_OPTS });
  act(() => {
    renderer = create(<div>{parse(html, options)}</div>);
  });
  return renderer!.root;
};
const event = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() });

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  void clearFetchedAvatars();
  clearInlineImageSizeCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('inline message images', () => {
  it('reserves a box before decode and remembers the natural aspect ratio on remount', () => {
    const html = '<img src="mxc://example/chart" style="opacity:0.8" alt="Chart">';
    const root = renderHtml(html);
    const image = root.findByType('img');
    expect(image.props.style).toEqual({ opacity: '0.8', width: '24rem', aspectRatio: '4 / 3' });
    expect(image.props.className).toBe('InlineImage InlineImageLoading');

    act(() => {
      image.props.onLoad({ currentTarget: { naturalWidth: 500, naturalHeight: 1000 } });
    });
    expect(image.props.className).toBe('InlineImage');
    expect(getInlineImageSize(mx, 'plain:mxc://example/chart')).toEqual({
      width: 500,
      height: 1000,
    });
    act(() => renderer!.unmount());

    const remounted = renderHtml(html).findByType('img');
    expect(remounted.props.className).toBe('InlineImage');
    expect(remounted.props.style).toEqual({
      opacity: '0.8',
      width: 'min(500px, calc(24rem * 0.5))',
      aspectRatio: '500 / 1000',
    });

    const options = getReactCustomHtmlParser(mx, undefined, { linkifyOpts: LINKIFY_OPTS });
    act(() => renderer!.update(<div>{parse('<img src="mxc://example/other">', options)}</div>));
    expect(renderer!.root.findByType('img').props.style).toEqual({
      width: '24rem',
      aspectRatio: '4 / 3',
    });
  });

  it('forwards onLoad and removes the tint even when the image reports no natural width', () => {
    const onLoad = vi.fn();
    act(() => {
      renderer = create(
        <InlineImage client={mx} mxcUri="mxc://example/chart" src={url} onLoad={onLoad} />
      );
    });
    const image = renderer!.root.findByType('img');
    expect(image.props.className).toBe('InlineImage InlineImageLoading');
    const load = { currentTarget: { naturalWidth: 0, naturalHeight: 0 } };
    act(() => {
      image.props.onLoad(load);
    });
    expect(onLoad).toHaveBeenCalledExactlyOnceWith(load);
    expect(image.props.className).toBe('InlineImage');
    expect(image.props.style).toBeUndefined();
  });

  it('styles an mxc image, preserves its dimensions, and opens the existing viewer on click', () => {
    const root = renderHtml(
      '<img src="mxc://example/chart" alt="chart" width="1600" height="1200">'
    );
    const image = root.findByType('img');
    expect(image.props).toMatchObject({
      className: 'InlineImage',
      src: url,
      alt: 'chart',
      width: '1600',
      height: '1200',
      loading: 'lazy',
    });
    expect(image.props.style).toBeUndefined();
    expect(root.findAllByType(ImageOverlay)).toHaveLength(0);
    const button = root.findByType('button');
    expect(button.props).toMatchObject({ type: 'button', 'aria-label': 'chart' });
    const click = event();
    act(() => {
      button.props.onClick(click);
    });
    expect(click.preventDefault).toHaveBeenCalled();
    expect(click.stopPropagation).toHaveBeenCalled();
    const overlay = root.findByType(ImageOverlay);
    expect(overlay.props).toMatchObject({ src: url, alt: 'chart', inferDownloadExtension: true });
    act(() => {
      overlay.props.requestClose();
    });
    expect(root.findAllByType(ImageOverlay)).toHaveLength(0);
  });

  it('does not synthesize dimensions when a CSS sizing property is supplied', () => {
    const root = renderHtml('<img src="mxc://example/chart" style="inline-size:10rem">');
    const image = root.findByType('img');
    expect(image.props.className).toBe('InlineImage');
    expect(image.props.style).toEqual({ inlineSize: '10rem' });
  });

  it.each([
    '<img src="mxc://example/chart" alt="Report">',
    '<strong><img src="mxc://example/chart" alt="Report"></strong>',
  ])('preserves link navigation for a linked image: %s', (content) => {
    const root = renderHtml(`<a href="https://example.org/report">${content}</a>`);
    const link = root.findByType('a');
    expect(link.props.href).toBe('https://example.org/report');
    expect(link.findByType('img').props).toMatchObject({
      className: 'InlineImage',
      src: url,
      alt: 'Report',
      loading: 'lazy',
    });
    expect(link.findByType('img').props.style).toBeUndefined();
    expect(root.findAllByType('button')).toHaveLength(0);
    expect(root.findAllByType(ImageOverlay)).toHaveLength(0);
  });

  it('names an image without alt text', () => {
    const root = renderHtml('<img src="mxc://example/chart">');
    expect(root.findByType('button').props['aria-label']).toBe('View');
  });

  it('keeps emoticons small and non-interactive', () => {
    const root = renderHtml('<img src="mxc://example/chart" data-mx-emoticon alt=":chart:">');
    const image = root.findByType('img');
    expect(image.props).toMatchObject({ className: 'Emoticon', alt: ':chart:', src: url });
    expect(image.props.style).toBeUndefined();
    expect(root.findAllByType('button')).toHaveLength(0);
    expect(image.props.onClick).toBeUndefined();
    expect(image.props.tabIndex).toBeUndefined();
    expect(root.findAllByType(ImageOverlay)).toHaveLength(0);
  });

  it('does not turn external images into interactive media', () => {
    const root = renderHtml('<img src="https://example.org/chart.png" alt="chart">');
    expect(root.findAllByType('img')).toHaveLength(0);
    expect(root.findAllByType(ImageOverlay)).toHaveLength(0);
    expect(root.findByType('div').children).toEqual(['chart']);
  });

  it('shows a rasterized inline SVG and gives the viewer the SVG bytes even after cache eviction', async () => {
    vi.stubGlobal('window', { location: { protocol: 'capacitor:' } });
    vi.stubGlobal('navigator', {});
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>';
    const png = new Blob(['raster'], { type: 'image/png' });
    vi.stubGlobal('document', {});
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        naturalWidth = 32;
        naturalHeight = 32;
        decode = () => Promise.resolve();
      }
    );
    vi.spyOn(dom, 'getThumbnail').mockResolvedValue(png);
    let blobs = 0;
    const fetchMock = vi.fn(async () => new Response(new Blob([svg], { type: 'image/svg+xml' })));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobs += 1;
      return `blob:inline-${blobs}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const options = getReactCustomHtmlParser(mx, undefined, {
      linkifyOpts: LINKIFY_OPTS,
      useAuthentication: true,
    });
    act(() => {
      renderer = create(<div>{parse('<img src="mxc://example/chart" alt="chart">', options)}</div>);
    });
    expect(renderer!.root.findByType('span').props).toMatchObject({
      'aria-hidden': true,
      style: { width: '24rem', aspectRatio: '4 / 3' },
    });
    await act(async () => {
      await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));
    });

    expect(fetchMock).toHaveBeenCalledWith(url, {
      headers: { Authorization: 'Bearer cap-token' },
      cache: 'no-store',
    });
    expect(renderer!.root.findByType('img').props.src).toBe('blob:inline-1');

    // Evict the cached blob URL before opening the overlay; clicking must fetch a fresh live URL.
    await clearFetchedAvatars();
    act(() => {
      renderer!.root.findByType('button').props.onClick(event());
    });
    await act(async () => {
      await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const overlay = renderer!.root.findByType(ImageOverlay);
    expect(overlay.props).toMatchObject({ src: 'blob:inline-2', alt: 'chart' });
    const original = overlay.props.downloadBlob as Blob;
    expect(original.type).toBe('image/svg+xml');
    expect(await original.text()).toBe(svg);
    expect(URL.createObjectURL).toHaveBeenNthCalledWith(1, png);
    expect(URL.createObjectURL).toHaveBeenNthCalledWith(2, png);
  });

  it('keeps accessible link text for a linked image and falls back to alt text for failed emoticons on Capacitor', async () => {
    vi.stubGlobal('window', { location: { protocol: 'capacitor:' } });
    vi.stubGlobal('navigator', {});
    let finishFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finishFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unused');

    const options = getReactCustomHtmlParser(mx, undefined, {
      linkifyOpts: LINKIFY_OPTS,
      useAuthentication: true,
    });
    act(() => {
      renderer = create(
        <div>
          {parse(
            '<a href="https://example.org/report"><img src="mxc://example/chart" alt="Report"></a>' +
              '<img src="mxc://example/chart" data-mx-emoticon alt=":parrot:">',
            options
          )}
        </div>
      );
    });

    // While fetching, the anchor stays labelled by its alt text and the emoticon does not flash text.
    const link = renderer!.root.findByType('a');
    expect(JSON.stringify(renderer!.toJSON())).toContain('Report');
    expect(JSON.stringify(renderer!.toJSON())).not.toContain(':parrot:');
    expect(link.findAllByType('img')).toHaveLength(0);

    // After a failed Bearer fetch, both keep their fallback text.
    finishFetch(new Response('', { status: 404 }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(link.findAllByType('img')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('Report');
    expect(JSON.stringify(renderer!.toJSON())).toContain(':parrot:');
  });
});
