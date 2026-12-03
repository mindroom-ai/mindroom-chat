// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UrlPreviewCard } from './UrlPreviewCard';
import { ImageOverlay } from '../content/ImageOverlay';
import { Rich, Clamp } from './UrlPreview.css';
import { Grid, TallTile } from './UrlPreviewCard.css';
import type { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';

const { mx, download, overlay, originalSvg, createUrl, revokeUrl } = vi.hoisted(() => ({
  mx: {
    getUrlPreview: vi.fn(),
    getHomeserverUrl: () => 'https://media.example',
    mxcUrlToHttp: vi.fn(
      (mxc: string, width?: number) =>
        mxc.replace('mxc://', 'https://') + (width ? `?width=${width}` : '')
    ),
  },
  download: vi.fn<typeof downloadCachedAttachment>(),
  overlay: vi.fn<(_props: ComponentProps<typeof ImageOverlay>) => null>(() => null),
  originalSvg: new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }),
  createUrl: vi.fn(() => 'blob:preview-video'),
  revokeUrl: vi.fn(),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => true,
}));
vi.mock('../../event-store/cache/attachmentRepository', () => ({
  downloadCachedAttachment: download,
}));
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: overlay }));
vi.mock('../../avatars/useAvatarImage', () => ({
  useAvatarImage: (src?: string) =>
    src?.endsWith('/original.svg')
      ? { imageSrc: 'blob:rasterized', downloadBlob: originalSvg }
      : { imageSrc: src, onImageError: () => undefined },
}));

const article = 'https://journal.example/guide';
const film = 'https://youtu.be/ExAmplE_0-1?t=1m30s';
const mxc = (id: string) => `mxc://media.example/${id}`;
const post = {
  version: 1,
  kind: 'post',
  platform: 'x',
  author: {
    name: 'Sample Naturalist',
    handle: 'sample.test',
    avatar: mxc('avatar'),
    verified: true,
  },
  created_at: '2026-06-01T12:00:00.000Z',
  text: 'Field notes\nFrom a small reserve.',
};
const pictures = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    kind: 'image',
    url: mxc(`photo-${i}`),
    alt: `Field photo ${i}`,
  }));
let container: HTMLDivElement;
let root: Root;

const render = async (data: unknown, url = article, compact = false) => {
  mx.getUrlPreview.mockResolvedValueOnce(data);
  await act(async () => root.render(createElement(UrlPreviewCard, { url, ts: 1, compact })));
};
// Vanilla Extract recipes return several space-separated classes.
const withClasses = (classes: string) => `.${classes.split(' ').join('.')}`;
const click = async (selector: string) => {
  const button = container.querySelector<HTMLButtonElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => button?.click());
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revokeUrl;
    }
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('UrlPreviewCard', () => {
  it('paints nothing while loading, on failure, or for an empty preview', async () => {
    let reject!: (error: Error) => void;
    mx.getUrlPreview.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      })
    );
    await act(async () => root.render(createElement(UrlPreviewCard, { url: article, ts: 1 })));
    expect(container.firstElementChild).toBeNull();
    expect(mx.getUrlPreview).toHaveBeenCalledWith(article, 1);
    await act(async () => reject(new Error('Preview unavailable')));
    expect(container.firstElementChild).toBeNull();
    await render({}, 'https://empty.example/');
    expect(container.firstElementChild).toBeNull();
  });

  it.each([
    ['unknown', 256],
    [640, 960],
  ] as const)(
    'uses a square or large banner for %s width and lazily loads the original',
    async (width, size) => {
      await render({
        'og:title': 'Guide',
        'og:image': mxc('original.svg'),
        'og:image:width': width,
        'og:image:height': 360,
        'og:image:alt': 'Hand-drawn map',
      });
      expect(container.firstElementChild?.matches(withClasses(Rich))).toBe(size === 960);
      expect(container.querySelector('img')?.getAttribute('src')).toContain(`?width=${size}`);
      expect(mx.mxcUrlToHttp).not.toHaveBeenCalledWith(
        mxc('original.svg'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      );
      expect(overlay).not.toHaveBeenCalled();
      await click('button');
      expect(overlay.mock.lastCall?.[0]).toMatchObject({
        src: 'blob:rasterized',
        downloadBlob: originalSvg,
        alt: 'Hand-drawn map',
      });
    }
  );

  it('renders a text-only card and displays direction controls rather than obeying them', async () => {
    await render({
      'og:site_name': 'Ledger \u202eLabel',
      'og:title': 'Atlas\u202eText',
      'og:description': 'Notes\u2067 for a trip\u2069.',
      'og:url': 'https://spoof.example/',
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toMatchObject({
      href: article,
      target: '_blank',
      rel: 'noreferrer noopener',
    });
    expect(container.textContent).toContain(
      'Ledger <U+202E>LabelAtlas<U+202E>TextNotes<U+2067> for a trip<U+2069>.'
    );
    expect(container.querySelector(`p${withClasses(Clamp({ lines: 4 }))}`)?.textContent).toBe(
      'Notes<U+2067> for a trip<U+2069>.'
    );
  });

  it('does not mount YouTube until an explicit Play, and never embeds in compact mode', async () => {
    await render({ 'og:title': 'Sample film', 'og:image': mxc('poster') }, film);
    expect(container.querySelector('iframe')).toBeNull();
    await click('button[aria-label="Play video"]');
    const frame = container.querySelector('iframe');
    expect(frame?.src).toBe(
      'https://www.youtube-nocookie.com/embed/ExAmplE_0-1?autoplay=1&rel=0&start=90'
    );
    expect(frame?.title).toBe('Sample film');
    expect(frame?.hasAttribute('allowfullscreen')).toBe(true);
    expect(frame?.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
    await act(async () =>
      root.render(createElement(UrlPreviewCard, { url: film, ts: 1, compact: true }))
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('a[aria-label="Open on YouTube"]')).toMatchObject({
      href: film,
    });
    expect(container.querySelector('img')?.src).toContain('width=256');
    expect(container.querySelector(`.${Rich}`)).toBeNull();
  });

  it.each(['adaptive', 'social'])(
    'loads an authenticated %s video on click and cleans up on unmount',
    async (variant) => {
      const video = mxc('video');
      download.mockResolvedValueOnce(new Blob(['placeholder'], { type: 'video/mp4' }));
      const data =
        variant === 'adaptive'
          ? { 'og:video': video, 'og:image': mxc('poster') }
          : {
              'io.mindroom.preview': {
                ...post,
                media: [{ kind: 'video', url: video, thumbnail: mxc('poster') }],
              },
            };
      await render(data);
      expect(download).not.toHaveBeenCalled();
      expect(container.querySelector('video')).toBeNull();
      await click('button[aria-label="Play video"]');
      expect(download).toHaveBeenCalledWith(mx, expect.objectContaining({ mxcUri: video }), {
        signal: expect.any(AbortSignal),
      });
      expect(container.querySelector('video')).toMatchObject({
        src: 'blob:preview-video',
        controls: true,
        autoplay: true,
        playsInline: true,
      });
      await act(async () => root.render(null));
      expect(revokeUrl).toHaveBeenCalledWith('blob:preview-video');
      expect(download.mock.lastCall?.[2]?.signal?.aborted).toBe(true);
    }
  );

  it('does not create an object URL if a video download finishes after its card unmounts', async () => {
    let finish!: (blob: Blob) => void;
    download.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        finish = resolve;
      })
    );
    await render({ 'og:video': mxc('video') });
    await click('button[aria-label="Play video"]');
    await act(async () => root.render(null));
    await act(async () => finish(new Blob(['late video'])));
    expect(createUrl).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4] as const)(
    'shows %d proxied social photos; the first opens in the viewer',
    async (count) => {
      await render({ 'io.mindroom.preview': { ...post, media: pictures(count) } });
      const photos = container.querySelectorAll<HTMLImageElement>('img[alt^="Field photo"]');
      expect(photos).toHaveLength(count);
      expect(photos[0]?.src).toContain(`width=${count === 1 ? 960 : 640}`);
      if (count !== 1) expect(container.querySelector(withClasses(Grid({ count })))).not.toBeNull();
      expect(Boolean(container.querySelector(`.${TallTile}`))).toBe(count === 3);
      expect(container.querySelector<HTMLImageElement>('img[alt=""]')?.src).toContain('width=96');
      expect(container.querySelector('time')?.getAttribute('datetime')).toBe(post.created_at);
      expect(container.querySelector('[aria-label="Verified"]')).not.toBeNull();
      await click('button[aria-label="Field photo 0"]');
      expect(overlay.mock.lastCall?.[0]).toMatchObject({ src: 'https://media.example/photo-0' });
    }
  );

  it('reveals bidi controls throughout a long post and quote, with an accessible expansion toggle', async () => {
    const quoteUrl = 'https://quoted.example/guide';
    await render({
      'io.mindroom.preview': {
        ...post,
        platform: 'bluesky',
        text: 'Post\u202e\n'.repeat(9),
        author: { name: 'Sample\u200f', handle: 'Handle\u200e' },
        quote: {
          author: { name: 'Quote\u2067name' },
          text: 'Reply\u2069',
          url: quoteUrl,
          media_thumbnail: mxc('quote-thumb'),
        },
      },
    });
    expect(container.textContent).toContain('Sample<U+200F>@Handle<U+200E>');
    expect(container.querySelector('a')?.textContent).toBe('Bluesky');
    expect(container.textContent).toContain('Post<U+202E>');
    expect(container.querySelector(`a[href="${quoteUrl}"]`)?.textContent).toContain(
      'Quote<U+2067>nameReply<U+2069>'
    );
    expect(container.querySelector(`a[href="${quoteUrl}"] img`)?.getAttribute('src')).toContain(
      'width=256'
    );
    expect(container.querySelector(withClasses(Clamp({ lines: 8 })))).not.toBeNull();
    await click('button[aria-expanded="false"]');
    expect(container.querySelector('button[aria-expanded="true"]')?.textContent).toContain(
      'Show less'
    );
    expect(container.querySelector(withClasses(Clamp({ lines: 8 })))).toBeNull();
  });
});
