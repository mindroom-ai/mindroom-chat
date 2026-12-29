import type { BrowserContext } from '@playwright/test';

// An invented 16x16 blue square with a white stripe, encoded as an RGBA PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAYElEQVR42qXTDQoAEAyG4fcuLuhcLknKSvKzfVaE1SM/o45IuUiN3v0g2EBFmCcKwroQRdgtRhBOCS/CLelBeO3wQvCc84bgve0TQuTNdwjRn7ciKP9/RlCr0IKfUu7RALSWdB8lisdkAAAAAElFTkSuQmCC',
  'base64'
);

const icoDirectory = Buffer.alloc(22);
icoDirectory.writeUInt16LE(1, 2); // ICO, not CUR
icoDirectory.writeUInt16LE(1, 4); // One image entry
icoDirectory.set([16, 16], 6);
icoDirectory.writeUInt16LE(1, 10); // One color plane
icoDirectory.writeUInt16LE(32, 12);
icoDirectory.writeUInt32LE(PNG.length, 14);
icoDirectory.writeUInt32LE(icoDirectory.length, 18);
const ICO = Buffer.concat([icoDirectory, PNG]);

const MEDIA_ID = 'fixture-icon';

/** Stub only the homeserver endpoints; the app still uses the SDK and authenticated browser fetch. */
export const routeFaviconPreviews = async (
  context: BrowserContext,
  homeserver: string,
  format: 'ico' | 'png'
) => {
  const previews: string[] = [];
  const downloads: string[] = [];
  const server = new URL(homeserver).hostname;
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'authorization',
  };
  const image = format === 'ico' ? ICO : PNG;
  const contentType = format === 'ico' ? 'image/x-icon' : 'image/png';
  const mediaPath = `${homeserver}/_matrix/client/v1/media/download/${server}/${MEDIA_ID}`;
  await context.route(`${homeserver}/_matrix/**/preview_url?*`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (route.request().method() !== 'GET') return route.fallback();
    const target = new URL(route.request().url()).searchParams.get('url');
    if (!target) return route.fulfill({ headers, json: {} });
    previews.push(target);
    const isIcon = target.endsWith('/favicon.ico');
    if (isIcon && !route.request().headers().authorization?.startsWith('Bearer ')) {
      return route.fulfill({ headers, status: 401, json: {} });
    }
    await route.fulfill({
      headers,
      json: isIcon
        ? target.includes('broken-site.com')
          ? {}
          : { 'og:image': `mxc://${server}/${MEDIA_ID}`, 'matrix:image:size': image.length }
        : {
            'og:title': `Link preview: ${new URL(target).pathname}`,
            'og:description': 'Read the latest notes and find links to related pages.',
          },
    });
  });
  await context.route(`${mediaPath}?*`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (route.request().method() !== 'GET') return route.fallback();
    const url = new URL(route.request().url());
    if (
      route.request().headers().authorization?.startsWith('Bearer ') &&
      url.searchParams.get('allow_redirect') === 'false'
    )
      downloads.push(server);
    await route.fulfill({
      contentType,
      headers: { ...headers, 'content-disposition': 'attachment' },
      body: image,
    });
  });
  return { previews, downloads };
};
