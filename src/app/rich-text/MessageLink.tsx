import { isInAppDestinationHref } from '../destinations/destinationUrl';
import { NATIVE_APP_WEB_ORIGIN } from '../routes/nativeAppOrigin';
import { ComponentPropsWithoutRef, createContext, use, type ReactNode } from 'react';

// Message previews supply the icon; spoilers and other passive surfaces omit the renderer.
export const LinkFaviconContext = createContext<
  ((href: string, iconUrl: string) => ReactNode) | undefined
>(undefined);

const appHostname = new URL(NATIVE_APP_WEB_ORIGIN).hostname;

const getIconUrl = (href: string): string | undefined => {
  if (isInAppDestinationHref(href)) return undefined;
  try {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
      return undefined;
    }
    const hostname = url.hostname.replace(/\.$/, '');
    // Send only public-looking DNS names, never paths, credentials, IPs, or local names.
    const labels = hostname.split('.');
    if (
      hostname.length > 253 ||
      labels.length < 2 ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      !/[a-z]/i.test(labels[labels.length - 1]!) ||
      /\.(?:localhost|local|internal|lan|home|arpa|test|invalid|example|onion)$/i.test(hostname) ||
      hostname === 'matrix.to' ||
      hostname === 'www.matrix.to' ||
      hostname === globalThis.location?.hostname.replace(/\.$/, '') ||
      hostname === appHostname
    ) {
      return undefined;
    }
    return `https://${hostname}/favicon.ico`;
  } catch {
    return undefined;
  }
};

export function MessageLink({
  children,
  showFavicon = false,
  ...props
}: ComponentPropsWithoutRef<'a'> & { showFavicon?: boolean }) {
  const renderIcon = use(LinkFaviconContext);
  const { href } = props;
  const iconUrl = showFavicon && renderIcon && href ? getIconUrl(href) : undefined;
  return (
    <a {...props}>
      {href && iconUrl && renderIcon?.(href, iconUrl)}
      {children}
    </a>
  );
}
