import { getAppPathFromHref, getOriginBaseUrl } from '../routes/pathUtils';
import { NATIVE_APP_WEB_ORIGIN } from '../routes/nativeAppOrigin';
import { isRecord } from '../lib/isRecord';

export const DESTINATION_SCHEME = 'mindroom://ui/';
export const DESTINATION_ROUTE_PREFIX = '/ui/';
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Neither URL normalization nor form decoding should silently remove these characters.
// eslint-disable-next-line no-control-regex
const unsafe = /[\\\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u;

export type DestinationParams = Readonly<Record<string, string>>;
export type ParsedDestinationHref = { destination: string; params: DestinationParams };
export type DestinationAddressing = { baseUrl?: string };

export const isDestinationPath = (path: unknown): path is string => {
  if (typeof path !== 'string' || path.length > 389 || unsafe.test(path)) return false;
  const segments = path.split('/');
  return segments.length <= 6 && segments.every((segment) => SEGMENT.test(segment));
};

export const areDestinationParams = (params: unknown): params is DestinationParams => {
  if (!isRecord(params)) return false;
  const entries = Object.entries(params);
  return (
    entries.length <= 8 &&
    entries.every(
      ([name, value]) =>
        SEGMENT.test(name) &&
        typeof value === 'string' &&
        value.length <= 510 &&
        [...value].length <= 255 &&
        !unsafe.test(value)
    )
  );
};

const parseQuery = (search: string): DestinationParams | undefined => {
  if (!search) return {};
  const parts = search.split('&');
  if (parts.length > 8) return undefined;
  const entries = new Map<string, string>();
  const decode = (part: string) => decodeURIComponent(part.replace(/\+/g, ' '));
  try {
    for (const part of parts) {
      const equals = part.indexOf('=');
      const name = decode(equals === -1 ? part : part.slice(0, equals));
      if (entries.has(name)) return undefined;
      entries.set(name, equals === -1 ? '' : decode(part.slice(equals + 1)));
    }
  } catch {
    return undefined;
  }
  const params = Object.fromEntries(entries);
  return areDestinationParams(params) ? params : undefined;
};

const parseTarget = (target: string): ParsedDestinationHref | undefined => {
  if (target.length > 28000 || unsafe.test(target) || target.includes('#')) return undefined;
  const index = target.indexOf('?');
  const destination = (index === -1 ? target : target.slice(0, index)).replace(/\/$/, '');
  if (!isDestinationPath(destination)) return undefined;
  const params = parseQuery(index === -1 ? '' : target.slice(index + 1));
  return params && { destination, params };
};

const parseSchemeHref = (href: string) => {
  if (!href.startsWith(DESTINATION_SCHEME) || /[\s<>"]/.test(href)) return undefined;
  const target = href.slice(DESTINATION_SCHEME.length);
  const queryIndex = target.indexOf('?');
  if (
    queryIndex !== -1 && target.slice(queryIndex + 1).split('&').some((pair) => !pair.includes('='))
  ) {
    return undefined;
  }
  return parseTarget(target);
};

/** Syntax only: a link from a newer client still needs an honest result on activation. */
export const isMindroomUiHref = (href: string): boolean => !!parseSchemeHref(href);

const appPath = (href: string, options?: DestinationAddressing): string => {
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  if (!/^https?:\/\//i.test(href) || unsafe.test(href)) return '';
  const base = options?.baseUrl ?? getOriginBaseUrl();
  const official = getAppPathFromHref(NATIVE_APP_WEB_ORIGIN, href);
  const local = base && getAppPathFromHref(base, href);
  const hash = !options && getAppPathFromHref(getOriginBaseUrl(true), href);
  return hash || local || official;
};

const parseUiPath = (path: string) => parseTarget(path.slice(DESTINATION_ROUTE_PREFIX.length));

export function parseDestinationHref(
  href: string,
  options?: DestinationAddressing
): ParsedDestinationHref | undefined {
  if (href.startsWith(DESTINATION_SCHEME)) return parseSchemeHref(href);
  const path = appPath(href, options);
  if (path.startsWith(DESTINATION_ROUTE_PREFIX)) return parseUiPath(path);
  const legacy = /^\/settings(?:\/([^/?#]+))?\/?(?:\?([^#]*))?$/.exec(path);
  if (!legacy || unsafe.test(path)) return undefined;
  try {
    const page = legacy[1] && decodeURIComponent(legacy[1]);
    if (page && !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/.test(page)) return undefined;
    const params = parseQuery(legacy[2] ?? '');
    return params && { destination: page ? `settings/${page}` : 'settings', params };
  } catch {
    return undefined;
  }
}

// Message links must be portable scheme URLs or absolute Share/Universal Link URLs, not
// relative routes, auth links or legacy portal handoffs.
const parseInAppDestinationHref = (href: string, options?: DestinationAddressing) => {
  if (href.startsWith(DESTINATION_SCHEME)) return parseSchemeHref(href);
  if (href.startsWith('/')) return undefined;
  const path = appPath(href, options);
  return path.startsWith(DESTINATION_ROUTE_PREFIX) ? parseUiPath(path) : undefined;
};

export const isInAppDestinationHref = (href: string, options?: DestinationAddressing): boolean =>
  !!parseInAppDestinationHref(href, options);

const formatTarget = (destination: string, params: DestinationParams = {}): string => {
  const pairs = Object.keys(params)
    .sort()
    .map(
      (name) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(params[name] ?? '').replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
    );
  return `${destination}${pairs.length ? `?${pairs.join('&')}` : ''}`;
};

export const formatDestinationUrl = (destination: string, params?: DestinationParams): string =>
  `${DESTINATION_SCHEME}${formatTarget(destination, params)}`;

export const formatDestinationWebPath = (destination: string, params?: DestinationParams): string =>
  `${DESTINATION_ROUTE_PREFIX}${formatTarget(destination, params)}`;

export const normalizeDestinationForCompare = (
  href: string,
  options?: DestinationAddressing
): string | undefined => {
  const target = parseInAppDestinationHref(href, options);
  return target && formatDestinationUrl(target.destination, target.params);
};
