import type { BrowserContext } from '@playwright/test';

// A 1x1 ICO with a 32-bit bitmap and a transparent-mask row.
const ICO = Buffer.from(
  '00000100010001010000010020003000000016000000280000000100000002000000010020000000000004000000000000000000000000000000000000003399ccff00000000',
  'hex'
);
const MEDIA_ID = 'fixture-icon';

/** Stub only the homeserver endpoints; the app still uses the SDK and authenticated browser fetch. */
export const routeFaviconPreviews = async (context: BrowserContext, homeserver: string) => {
  const previews: string[] = [];
  const downloads: string[] = [];
  const server = new URL(homeserver).hostname;
  const headers = { 'access-control-allow-origin': '*' };
  const mediaPath = `${homeserver}/_matrix/client/v1/media/download/${server}/${MEDIA_ID}`;
  await context.route(`${homeserver}/_matrix/**/preview_url?*`, async (route) => {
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
          : { 'og:image': `mxc://${server}/${MEDIA_ID}`, 'matrix:image:size': ICO.length }
        : { 'og:title': `Link preview: ${new URL(target).pathname}` },
    });
  });
  await context.route(`${mediaPath}?*`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const url = new URL(route.request().url());
    if (
      route.request().headers().authorization?.startsWith('Bearer ') &&
      url.searchParams.get('allow_redirect') === 'false'
    )
      downloads.push(server);
    await route.fulfill({
      contentType: 'image/x-icon',
      headers: { ...headers, 'content-disposition': 'attachment' },
      body: ICO,
    });
  });
  return { previews, downloads };
};
