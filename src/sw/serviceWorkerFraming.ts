import { framingHeaders, isUnframeablePagePath } from '../../scripts/frame-headers.mjs';

/**
 * The service worker answers app routes with index.html, from its cache or the server, and the
 * headers it was sent with. The pairing and invite pages allow no frame at all, so their answers
 * get their own framing headers (scripts/frame-headers.mjs) whatever index.html carried.
 * Other answers, and those whose headers a worker cannot read (opaque redirects), pass unchanged.
 */
export const withPageFraming = (requestUrl: string, response: Response): Response => {
  if (response.type !== 'basic' && response.type !== 'default') return response;
  const { pathname } = new URL(requestUrl);
  if (!isUnframeablePagePath(pathname)) return response;
  const headers = new Headers(response.headers);
  Object.entries(framingHeaders(pathname)).forEach(([name, value]) => headers.set(name, value));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
