import { useEffect, useRef } from 'react';
import { isBundledApp } from '../lib/nativeShell';
import { useComputerApiUrls } from '../computer/useComputerApiUrl';
import { linkTextMisleads } from '../rich-text/linkDestination';
import { decodeRouteParam, type ConnectionsView } from '../routes/pathUtils';
import { useOpenConnections } from '../routes/useOpenConnections';
import { useConnectionsServerOrigins } from './useConnectionsTransport';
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
export function agentLinkTarget(
  href: string,
  backendUrls: string[]
): { backendUrl: string; next: string } | undefined {
  const url = linkUrl(href);
  if (!url) return undefined;
  const action = AGENT_LINK_PATH.exec(url.pathname)?.[1] as keyof typeof LINK_TOKEN | undefined;
  if (
    !action ||
    !url.searchParams.get(LINK_TOKEN[action]) ||
    !PERSONAL_SCOPES.has(url.searchParams.get('execution_scope') ?? '')
  ) {
    return undefined;
  }
  const backendUrl = backendUrls.find((backend) => linkUrl(backend)?.origin === url.origin);
  return backendUrl ? { backendUrl, next: `${url.pathname}${url.search}` } : undefined;
}

/** Translate the known standalone pages and anchors, not arbitrary paths under /connections. */
function nativeLinkTarget(
  href: string,
  origins: string[]
): { view: ConnectionsView; server: string; agent?: string } | undefined {
  const url = linkUrl(href);
  if (!url || url.search || !origins.includes(url.origin)) return undefined;
  const server = url.origin;
  const pathname = url.pathname.replace(/\/$/, '');
  const { hash } = url;
  if (pathname === '/connections') {
    if (!hash) return { view: 'agents', server };
    if (hash === '#model-accounts') return { view: 'models', server };
  }
  if (pathname === '/connections/contacts' && !hash) return { view: 'contacts', server };
  if (pathname === '/connections/egress') {
    if (!hash) return { view: 'keys', server };
    const prefix = '#egress-agent-';
    const agent = hash.startsWith(prefix) ? decodeRouteParam(hash.slice(prefix.length)) : '';
    if (/^[a-zA-Z0-9_]+$/.test(agent)) return { view: 'keys', server, agent };
  }
  return undefined;
}

/** Known, trusted portal links go to Chat; explicit personal OAuth retains the browser flow. */
export function AgentConnectLinkFeature() {
  const { urls, discovered } = useComputerApiUrls();
  const origins = useConnectionsServerOrigins();
  const openConnections = useOpenConnections();
  const openPortal = useOpenConnectionsPortal(discovered);
  const latest = useRef({ urls, origins, openConnections, openPortal });
  latest.current = { urls, origins, openConnections, openPortal };

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return;
      const current = latest.current;
      const native = nativeLinkTarget(anchor.href, current.origins);
      const oauth =
        !native && !isBundledApp() ? agentLinkTarget(anchor.href, current.urls) : undefined;
      if (!native && !oauth) return;
      // Leave misleading links to CheckedMessageLink's confirmation dialog.
      if (linkTextMisleads(anchor.textContent ?? '', anchor.href)) return;
      if (native) {
        event.preventDefault();
        current.openConnections(native.view, { server: native.server, agent: native.agent });
      } else if (oauth && current.openPortal(oauth.backendUrl, { next: oauth.next }) === 'opened') {
        // A blocked popup leaves the click to the browser.
        event.preventDefault();
      }
    };
    // Capture runs before message renderers, which may stop the click from bubbling.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);

  return null;
}
