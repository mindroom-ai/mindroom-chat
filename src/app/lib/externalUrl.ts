const MAX_URL_LENGTH = 8192;
const OPENABLE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
// `access_token` as a parameter name (query, fragment, or a query inside the fragment), or
// `access_token=` anywhere, which also catches a nested redirect that carries one.
const ACCESS_TOKEN_RE = /[?&#]access_token(?:[=&#]|$)|access_token=/i;
// eslint-disable-next-line no-control-regex
const MAILTO_ATTACH_RE = /[?&]attach(?:ment)?(?:[=&#\0]|$)/i;

/** The text as written, percent-decoded once, and twice. Decodes byte by byte: never throws. */
const decodings = (value: string): string[] => {
  const decode = (text: string): string =>
    text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const once = decode(value);
  return [value, once, decode(once)];
};

/** One pass over the path segments: a `_matrix` segment followed later by a `media` segment. */
const isMediaPath = (pathname: string): boolean => {
  let inMatrix = false;
  return pathname
    .toLowerCase()
    .split(/[/\\]/)
    .some((segment) => {
      if (segment === '_matrix') inMatrix = true;
      return inMatrix && segment === 'media';
    });
};

/** The canonical form of a URL the app may hand to the system, or `undefined`. */
export const openableHref = (url: string): string | undefined => {
  // eslint-disable-next-line no-control-regex
  if (!url || url.length > MAX_URL_LENGTH || /[\0-\x1f\x7f]/.test(url)) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.href.length > MAX_URL_LENGTH || !OPENABLE_SCHEMES.has(u.protocol)) return undefined;
  if (u.username || u.password) return undefined;
  const texts = decodings(url);
  const paths = decodings(u.pathname);
  if (texts.some((text) => ACCESS_TOKEN_RE.test(text))) return undefined;
  if (u.protocol === 'mailto:') {
    // An authority (`mailto://host/x`) is no address; a blank path names nobody.
    if (u.host || u.href.startsWith('mailto://') || paths.some((path) => !path.trim()))
      return undefined;
    if (texts.some((text) => MAILTO_ATTACH_RE.test(text))) return undefined;
  }
  return paths.some(isMediaPath) ? undefined : u.href;
};
