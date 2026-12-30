// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { PaneCollapsedContext, PassivePeekContext } from '../../lib/hooks/usePaneCollapsed';
import { TimelineRowsPositioning } from '../url-preview/TimelineRowsPositioning';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { settingsAtom } from '../../preferences/settings';
import { shouldShowLinkFavicons } from '../../rich-text/linkFaviconPolicy';
import {
  factoryRenderLinkifyWithMention,
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
} from '../html/react-custom-html-parser';
import { MText } from './MsgTypeRenderers';
import { RenderBody } from './RenderBody';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'link-owner',
      version: '1.0.0',
      plugin: {
        messageLinks: [{ match: (url: URL) => url.pathname === '/plugin', Component: () => null }],
      },
    },
  ],
}));

const homeserver = 'https://matrix.example.org';
const roomId = '!room:example.org';
const iconPreview = 'https://github.com/favicon.ico';
const previewEndpoint = `${homeserver}/_matrix/client/v1/media/preview_url`;
const downloadEndpoint = `${homeserver}/_matrix/client/v1/media/download/example.org/site-icon?allow_redirect=false`;
// This suite mocks the browser decoder; the E2E fixture uses complete images.
const icoBytes = new Uint8Array(22);
icoBytes.set([0, 0, 1, 0, 1, 0]);
const icon = { 'og:image': 'mxc://example.org/site-icon', 'matrix:image:size': icoBytes.length };
const href = 'https://GitHub.com./private-path?token=opaque#section';

const pngHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const header = new DataView(bytes.buffer);
  header.setUint32(16, width);
  header.setUint32(20, height);
  return bytes;
};

const fetch = vi.fn<typeof globalThis.fetch>();
const createObjectURL = vi.fn<typeof URL.createObjectURL>();
const revokeObjectURL = vi.fn<typeof URL.revokeObjectURL>();
const decode = vi.fn<(src: string) => Promise<void>>();
const observers = new Map<Element, IntersectionObserverCallback>();
let afterObserve: ((target: Element) => void) | undefined;

const client = (authenticated = true, baseUrl = homeserver) =>
  createClient({ baseUrl, accessToken: authenticated ? 'test-token' : undefined });

const previewCalls = () =>
  fetch.mock.calls.filter(([url]) => String(url).startsWith(previewEndpoint));
const previewUrls = () =>
  previewCalls().map(([url]) => new URL(String(url)).searchParams.get('url'));
const downloadCalls = () => fetch.mock.calls.filter(([url]) => url === downloadEndpoint);
const imageResponse = () => new Response(icoBytes, { headers: { 'content-type': 'image/x-icon' } });

function respondWith(raw: object, media = imageResponse) {
  fetch.mockImplementation(async (url) =>
    String(url).startsWith(previewEndpoint) ? Response.json(raw) : media()
  );
}

function message(
  mx: ReturnType<typeof client>,
  {
    body = href,
    formatted_body,
    previewContent,
    mediaAutoLoad = true,
    urlPreview = true,
    encrypted = false,
    encUrlPreview = false,
    linkFavicons,
    authoritative = true,
  }: {
    body?: string;
    formatted_body?: string;
    previewContent?: { body: string };
    mediaAutoLoad?: boolean;
    urlPreview?: boolean;
    encrypted?: boolean;
    encUrlPreview?: boolean;
    linkFavicons?: boolean;
    authoritative?: boolean;
  } = {}
) {
  const show = shouldShowLinkFavicons({ mediaAutoLoad, urlPreview }, encrypted);
  const linkifyOpts = {
    ...LINKIFY_OPTS,
    render: factoryRenderLinkifyWithMention(() => undefined, show),
  };
  const options = getReactCustomHtmlParser(mx, roomId, { linkifyOpts, showLinkFavicons: show });
  const config = { messageRendering: { linkFavicons } };
  return (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={config} authority={authoritative ? config : 'pending'}>
        <MText
          content={{ body, formatted_body, format: 'org.matrix.custom.html', msgtype: 'm.text' }}
          previewContent={previewContent}
          renderBody={(props) => (
            <RenderBody {...props} htmlReactParserOptions={options} linkifyOpts={linkifyOpts} />
          )}
          renderUrlsPreview={(encrypted ? encUrlPreview : urlPreview) ? () => null : undefined}
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
}

function intersects(node: Element) {
  const observer = observers.get(node);
  if (observer)
    observer(
      [{ target: node, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    );
}

beforeEach(() => {
  fetch.mockReset();
  respondWith(icon);
  let nextSrc = 0;
  createObjectURL.mockReset().mockImplementation(() => `blob:site-icon-${++nextSrc}`);
  revokeObjectURL.mockReset();
  decode.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly notify: IntersectionObserverCallback) {}
      observe(target: Element) {
        observers.set(target, this.notify);
        afterObserve?.(target);
      }
      unobserve(target: Element) {
        observers.delete(target);
      }
      disconnect() {
        observers.clear();
      }
    }
  );
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode() {
        return decode(this.src);
      }
    }
  );
  Object.assign(URL, { createObjectURL, revokeObjectURL });
});

afterEach(() => {
  cleanup();
  afterObserve = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

it('coalesces pending and resolved lookups for visible links with the same canonical host', async () => {
  const mx = client();
  const { container } = render(message(mx));
  const second = render(message(mx, { body: 'https://github.com/other#part' }));
  expect(screen.getByRole('link', { name: href }).getAttribute('href')).toBe(href);
  expect(previewCalls()).toHaveLength(0);
  for (const link of screen.getAllByRole('link')) intersects(link);
  await waitFor(() => {
    expect(container.querySelector('a img')).not.toBeNull();
    expect(second.container.querySelector('a img')).not.toBeNull();
  });
  const third = render(
    message(mx, { formatted_body: '<a href="https://github.com/guide">Guide</a>' })
  );
  intersects(screen.getByRole('link', { name: 'Guide' }));
  await waitFor(() => expect(third.container.querySelector('a img')).not.toBeNull());
  expect(decode).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith(decode.mock.calls[0]?.[0]);
  const displayed = [container, second.container, third.container].map((root) =>
    root.querySelector('a img')?.getAttribute('src')
  );
  expect(new Set(displayed).size).toBe(displayed.length);
  for (const src of displayed) expect(revokeObjectURL).not.toHaveBeenCalledWith(src);
  expect(previewUrls()).toEqual([iconPreview]);
  expect(downloadCalls()).toHaveLength(1);
  for (const [, init] of fetch.mock.calls) {
    expect(init).toMatchObject({
      headers: { Authorization: 'Bearer test-token' },
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  }
  expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({
    size: icoBytes.length,
    type: 'image/x-icon',
  });
  expect(container.querySelector('a img')?.getAttribute('alt')).toBe('');
});

it('waits for the first intersection sample when the tab becomes visible', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const { container } = render(message(client()));
  const link = screen.getByRole('link');
  expect(fetch).not.toHaveBeenCalled();

  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fetch).not.toHaveBeenCalled();

  intersects(link);
  await waitFor(() => expect(container.querySelector('a img')).not.toBeNull());
  expect(previewUrls()).toEqual([iconPreview]);
});

it('observes a link again when a covering layer removes inert without scrolling', async () => {
  const mx = client();
  const { container } = render(<div inert>{message(mx)}</div>);
  const cover = container.firstElementChild!;
  const link = cover.querySelector('a')!;

  intersects(link);
  expect(fetch).not.toHaveBeenCalled();
  // Only a new subscription schedules an initial intersection without scrolling.
  afterObserve = (target) => {
    if (target === link) queueMicrotask(() => intersects(target));
  };
  await act(async () => cover.removeAttribute('inert'));
  await waitFor(() => expect(link.querySelector('img')).not.toBeNull());
});

it('aborts a pending preview on deactivation, refusing late media and new previews', async () => {
  const mx = client();
  let resolvePreview!: (response: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      resolvePreview = resolve;
    })
  );
  render(message(mx));
  intersects(screen.getByRole('link'));
  expect(previewUrls()).toEqual([iconPreview]);
  const signal = previewCalls()[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  markClientDeactivated(mx);
  expect(signal?.aborted).toBe(true);
  await act(async () => resolvePreview(Response.json(icon)));
  const late = render(message(mx, { body: 'https://www.python.org/late' }));
  intersects(late.getByRole('link', { name: 'https://www.python.org/late' }));
  await act(async () => {});
  expect(downloadCalls()).toHaveLength(0);
  expect(previewUrls()).toEqual([iconPreview]);
});

it.each(['mediaAutoLoad', 'urlPreview'] as const)(
  'skips pending icon media when %s turns off and retries on re-enable',
  async (setting) => {
    // Change only the rendering store, not the persisted defaults.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {});
    const store = createStore();
    const mx = client();
    let resolvePreview!: (response: Response) => void;
    fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreview = resolve;
      })
    );
    const frame = (enabled: boolean) => (
      <Provider store={store}>{message(mx, { [setting]: enabled })}</Provider>
    );
    const setEnabled = (enabled: boolean) => {
      act(() => store.set(settingsAtom, { ...store.get(settingsAtom), [setting]: enabled }));
      rerender(frame(enabled));
    };
    const { container, rerender } = render(frame(true));
    intersects(screen.getByRole('link'));
    expect(previewUrls()).toEqual([iconPreview]);
    setEnabled(false);
    await act(async () => resolvePreview(Response.json(icon)));
    expect(downloadCalls()).toHaveLength(0);

    setEnabled(true);
    intersects(screen.getByRole('link'));
    await waitFor(() => expect(container.querySelector('a img')).not.toBeNull());
    expect(previewUrls()).toEqual([iconPreview, iconPreview]);
  }
);

it('keeps same-origin Matrix cookies on both icon requests without allowing redirects', async () => {
  const origin = window.location.origin;
  fetch.mockImplementation(async (url) =>
    String(url).startsWith(`${origin}/_matrix/client/v1/media/preview_url`)
      ? Response.json(icon)
      : imageResponse()
  );
  const { container } = render(message(client(true, origin)));
  intersects(screen.getByRole('link'));
  await waitFor(() => expect(container.querySelector('a img')).not.toBeNull());
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) {
    expect(init).toMatchObject({
      headers: { Authorization: 'Bearer test-token' },
      credentials: 'include',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  }
});

it('starts fresh observation when positioned rows are revealed, not while initially hidden', async () => {
  const mx = client();
  const positioned = (hidden: boolean) => (
    <div style={{ visibility: hidden ? 'hidden' : undefined }}>
      <TimelineRowsPositioning value={hidden}>{message(mx)}</TimelineRowsPositioning>
    </div>
  );
  const { container, rerender } = render(positioned(true));
  const link = container.querySelector('a')!;
  intersects(link);
  expect(observers.has(link)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  rerender(positioned(false));
  expect(observers.has(link)).toBe(true);
  intersects(link);
  await waitFor(() => expect(link.querySelector('img')).not.toBeNull());
  expect(previewUrls()).toEqual([iconPreview]);
});

it('does not start a lookup for a CSS-hidden link, a collapsed pane or a passive peek', async () => {
  const mx = client();
  const { container } = render(
    <>
      <div style={{ visibility: 'hidden' }}>{message(mx)}</div>
      <PaneCollapsedContext value>{message(mx)}</PaneCollapsedContext>
      <PassivePeekContext value>{message(mx)}</PassivePeekContext>
    </>
  );
  for (const link of container.querySelectorAll('a')) intersects(link);
  await act(async () => {});
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { mediaAutoLoad: false },
  { urlPreview: false },
  { encrypted: true, encUrlPreview: true },
  { linkFavicons: false },
  { authoritative: false },
  { body: 'https://github.com/plugin' },
  { previewContent: { body: 'https://github.com/other' } },
  {
    formatted_body:
      '<span data-mx-spoiler><a href="https://github.com/private">Hidden link</a></span>',
  },
  {
    formatted_body:
      '<a href="https://github.com/private"><span data-mx-spoiler>Hidden label</span></a>',
  },
  {
    formatted_body:
      '<details><summary>More</summary><a href="https://github.com/private">Hidden link</a></details>',
  },
  { formatted_body: '<code>https://github.com/private</code>' },
  { formatted_body: '<img src="https://github.com/photo.png" alt="Not a link">' },
])('makes no icon lookup for excluded settings or content (%j)', async (options) => {
  const mx = client();
  const { container } = render(message(mx, options));
  const spoiler = container.querySelector<HTMLElement>('[data-mx-spoiler]');
  if (spoiler) act(() => spoiler.click());
  for (const link of container.querySelectorAll('a')) intersects(link);
  await act(async () => {});
  expect(previewCalls()).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { 'og:image': 'https://github.com/favicon.ico' },
  { 'og:image': 'mxc://example.org/../escape' },
  { 'matrix:image:size': undefined },
  { 'matrix:image:size': '4' },
  { 'matrix:image:size': 0 },
  { 'matrix:image:size': 1.5 },
  { 'matrix:image:size': 256 * 1024 + 1 },
  { 'og:type': 'website' },
  { 'og:title': '' },
  { 'og:url': 'https://github.com/' },
])('rejects a result without direct-image metadata (%j)', async (patch) => {
  const mx = client();
  respondWith({ ...icon, ...patch });
  const { container } = render(message(mx));
  intersects(screen.getByRole('link'));
  await act(async () => {});
  expect(previewUrls()).toEqual([iconPreview]);
  expect(downloadCalls()).toHaveLength(0);
  expect(container.querySelector('a img')).toBeNull();
});

it.each([
  ['valid PNG', 'image/png', pngHeader(256, 16), true],
  ['oversized PNG width', 'image/png', pngHeader(257, 16), false],
  ['oversized PNG height', 'image/png', pngHeader(16, 257), false],
  ['mislabeled ICO', 'image/x-icon', pngHeader(16, 16), false],
  ['mislabeled PNG', 'image/png', new Uint8Array(33), false],
  ['other raster format', 'image/gif', pngHeader(16, 16), false],
] as const)('checks %s before asking the browser to decode', async (_label, type, bytes, show) => {
  respondWith(
    { ...icon, 'matrix:image:size': bytes.length },
    () => new Response(bytes, { headers: { 'content-type': type } })
  );
  const { container } = render(message(client()));
  intersects(screen.getByRole('link'));
  await act(async () => {});
  expect(downloadCalls()).toHaveLength(1);
  expect(decode).toHaveBeenCalledTimes(show ? 1 : 0);
  expect(Boolean(container.querySelector('a img'))).toBe(show);
});

it.each([
  'no token',
  'preview redirect',
  'media redirect',
  'overflow',
  'unsafe MIME',
  'decode error',
])('keeps the link usable without another network lookup on remount after %s', async (problem) => {
  const mx = client(problem !== 'no token');
  if (problem === 'preview redirect')
    fetch.mockResolvedValue(Response.redirect('https://github.com/other'));
  if (problem === 'media redirect')
    respondWith(icon, () => Response.redirect('https://github.com/other'));
  if (problem === 'overflow')
    respondWith(
      icon,
      () =>
        new Response(new Uint8Array(icoBytes.length + 1), {
          headers: { 'content-type': 'image/x-icon' },
        })
    );
  if (problem === 'unsafe MIME')
    respondWith(icon, () => new Response('<x/>', { headers: { 'content-type': 'image/svg+xml' } }));
  if (problem === 'decode error') decode.mockRejectedValue(new Error('invalid image'));
  for (let i = 0; i < 2; i += 1) {
    const { container, unmount } = render(message(mx));
    intersects(screen.getByRole('link'));
    await act(async () => {});
    expect(container.querySelector('a img')).toBeNull();
    expect(screen.getByRole('link').textContent).toBe(href);
    unmount();
  }
  expect(previewCalls()).toHaveLength(problem === 'no token' ? 0 : 1);
  expect(downloadCalls()).toHaveLength(['no token', 'preview redirect'].includes(problem) ? 0 : 1);
});

it.each(['401', 'network rejection', 'decode error'] as const)(
  'can load an icon on remount after a five-minute cooldown for %s',
  async (problem) => {
    const now = problem === '401' ? Date.UTC(2026, 0, 1, 12) : Date.UTC(2026, 0, 1, 23, 59);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    if (problem === '401') fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    if (problem === 'network rejection')
      fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    if (problem === 'decode error') decode.mockRejectedValueOnce(new Error('invalid image'));
    const mx = client();

    const sample = async () => {
      const view = render(message(mx));
      await act(async () => intersects(screen.getByRole('link')));
      return view;
    };
    const failed = await sample();
    expect(failed.container.querySelector('a img')).toBeNull();
    failed.unmount();

    clock.mockReturnValue(now + 5 * 60_000 - 1);
    const coolingDown = await sample();
    expect(previewUrls()).toEqual([iconPreview]);
    expect(coolingDown.container.querySelector('a img')).toBeNull();
    coolingDown.unmount();

    clock.mockReturnValue(now + 5 * 60_000);
    const recovered = await sample();
    expect(previewUrls()).toEqual([iconPreview, iconPreview]);
    expect(recovered.container.querySelector('a img')).not.toBeNull();
  }
);

it('drops a pending old link after an edit and revokes displayed icons when the account changes', async () => {
  const first = client();
  const next = client();
  let resolvePreview!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    resolvePreview = resolve;
  });
  fetch.mockReturnValueOnce(pending);
  const { container, rerender, unmount } = render(message(first));
  intersects(screen.getByRole('link'));
  rerender(message(first, { body: 'https://www.python.org/another' }));
  intersects(screen.getByRole('link'));
  await waitFor(() => expect(container.querySelector('a img')).not.toBeNull());
  await act(async () => resolvePreview(Response.json(icon)));
  const oldSrc = container.querySelector('a img')?.getAttribute('src');
  for (const [src] of decode.mock.calls) expect(revokeObjectURL).toHaveBeenCalledWith(src);
  expect(revokeObjectURL).not.toHaveBeenCalledWith(oldSrc);
  rerender(message(next, { body: 'https://www.python.org/another' }));
  expect(container.querySelector('a img')).toBeNull();
  expect(revokeObjectURL).toHaveBeenCalledWith(oldSrc);
  intersects(screen.getByRole('link'));
  await waitFor(() => expect(container.querySelector('a img')).not.toBeNull());
  const nextSrc = container.querySelector('a img')?.getAttribute('src');
  expect(nextSrc).not.toBe(oldSrc);
  expect(revokeObjectURL).not.toHaveBeenCalledWith(nextSrc);
  expect(previewUrls()).toEqual([
    iconPreview,
    'https://www.python.org/favicon.ico',
    'https://www.python.org/favicon.ico',
  ]);
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith(nextSrc);
});
