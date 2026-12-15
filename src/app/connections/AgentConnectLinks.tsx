import { useEffect } from 'react';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isBundledApp } from '../lib/nativeShell';
import { useConnectionsHandoffServers } from './useConnectionsHandoffServers';
import { linkTextMisleads } from '../rich-text/linkDestination';
import { decodeRouteParam, type ConnectionsView } from '../routes/pathUtils';
import { useOpenConnections } from '../routes/useOpenConnections';
import { useConnectionsServerOrigins } from './useConnectionsTransport';
import { connectionsPortalPathname } from './openConnections';
import { useOpenConnectionsPortal } from './useOpenConnectionsPortal';

const AGENT_LINK_PATH = /^\/api\/oauth\/[^/]+\/(authorize|reset)$/;
const LINK_TOKEN = { authorize: 'connect_token', reset: 'reset_token' } as const;
const PERSONAL_SCOPES = new Set(['user', 'user_agent']);

const linkUrl = (href: string): URL | undefined => {
  try {
    const url = new URL(href);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password)
      return url;
  } catch {
    // The href is not an absolute URL.
  }
  return undefined;
};

/** Match only personal connect/reset actions; shared links and other OAuth routes stay external. */
export function personalOAuthPath(url: URL): string | undefined {
  const action = AGENT_LINK_PATH.exec(url.pathname)?.[1] as keyof typeof LINK_TOKEN | undefined;
  if (
    !action ||
    !url.searchParams.get(LINK_TOKEN[action]) ||
    !PERSONAL_SCOPES.has(url.searchParams.get('execution_scope') ?? '')
  ) {
    return undefined;
  }
  return `${url.pathname}${url.search}`;
}

/** Match known standalone pages and anchors for both Chat and browser handoff. */
function portalLinkTarget(
  url: URL
): { view: ConnectionsView; portalPath: string; agent?: string } | undefined {
  const portalPathname = connectionsPortalPathname(url);
  if (!portalPathname) return undefined;
  const pathname = portalPathname.replace(/\/$/, '');
  const { hash } = url;
  const portalPath = `${portalPathname}${hash}`;
  if (pathname === '/connections') {
    if (!hash) return { view: 'agents', portalPath };
    if (hash === '#model-accounts') return { view: 'models', portalPath };
  }
  if (pathname === '/connections/contacts' && !hash) return { view: 'contacts', portalPath };
  if (pathname === '/connections/egress') {
    if (!hash) return { view: 'keys', portalPath };
    const prefix = '#egress-agent-';
    const agent = hash.startsWith(prefix) ? decodeRouteParam(hash.slice(prefix.length)) : '';
    if (/^[a-zA-Z0-9_]+$/.test(agent)) return { view: 'keys', portalPath, agent };
  }
  return undefined;
}

/** Prefer Chat for trusted portal links; otherwise keep the web sign-in popup. */
export function AgentConnectLinkFeature() {
  const { urls } = useConnectionsHandoffServers(!isBundledApp(), 'personal');
  const origins = useConnectionsServerOrigins();
  const openConnections = useOpenConnections();
  const openPortal = useOpenConnectionsPortal();
  const latest = useLatestRef({ urls, origins, openConnections, openPortal });

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return;
      const url = linkUrl(anchor.href);
      // Leave misleading links to CheckedMessageLink's confirmation dialog.
      if (!url || linkTextMisleads(anchor.textContent ?? '', url.href)) return;
      const current = latest.current;
      const portal = portalLinkTarget(url);
      if (portal && current.origins.includes(url.origin)) {
        event.preventDefault();
        current.openConnections(portal.view, { server: url.origin, agent: portal.agent });
        return;
      }
      if (isBundledApp()) return;
      const next = portal ? undefined : personalOAuthPath(url);
      if (!portal && !next) return;
      const backendUrl = current.urls.find((backend) => linkUrl(backend)?.origin === url.origin);
      const options = portal ? { portalPath: portal.portalPath } : { next };
      // A blocked popup leaves the click to the browser.
      if (backendUrl && current.openPortal(backendUrl, options) === 'opened')
        event.preventDefault();
    };
    // Capture runs before message renderers, which may stop the click from bubbling.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [latest]);

  return null;
}
