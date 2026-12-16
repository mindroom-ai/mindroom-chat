import type { IOpenIDToken } from 'matrix-js-sdk';
import { decodeRouteParam, type ConnectionsView } from '../routes/pathUtils';

const PORTAL_ROOT = '/connections';
const PORTAL_PATH = `${PORTAL_ROOT}/`;
const PORTAL_CONTACTS_PATH = `${PORTAL_PATH}contacts`;
const PORTAL_KEYS_PATH = `${PORTAL_PATH}egress`;
const PORTAL_APPS_PATH = `${PORTAL_PATH}apps`;
const PORTAL_MODELS_PATH = `${PORTAL_PATH}models`;
const MODELS_HASH = '#model-accounts';
const AGENT_PREFIX = '#agent-';
const KEYS_AGENT_PREFIX = '#egress-agent-';
const HANDOFF_PATH = '/api/connections/session/handoff';
const PORTAL_WINDOW_NAME = 'mindroom-connections';
const READY_MESSAGE_TYPE = 'mindroom:connections-ready';
const OPENID_MESSAGE_TYPE = 'mindroom:connections-openid';
const DEFAULT_POLL_MS = 1000;

export class ConnectionsGrantRevoked extends Error {}

/** Read the proof at its point of use, after checking its grant is still current. */
export type ConnectionsProof = () => IOpenIDToken;

export type OpenConnectionsPortalOptions = {
  backendUrl: string;
  /** Request proof for `audience` (the popup origin), with a final check before delivery. */
  getOpenIdToken: (audience: string) => Promise<ConnectionsProof>;
  /** An agent's connect or reset link, as a path on the backend, that the portal opens once signed in. */
  next?: string;
  /** A Connections portal path, optionally with a fragment. */
  portalPath?: string;
  win?: Window;
  pollMs?: number;
};

/** The canonical pathname of a query-free Connections portal URL. */
const connectionsPortalPathname = ({ pathname, search }: URL): string | undefined => {
  if (search !== '') return undefined;
  if (pathname === PORTAL_ROOT) return PORTAL_PATH;
  return pathname.startsWith(PORTAL_PATH) ? pathname : undefined;
};

// Match StandaloneConnectionsHost's agent IDs and send it a literal ID it can read.
const isPortalAgentName = (name: string): boolean => /^[\w-]+$/.test(name);

const agentFromHash = (hash: string, prefix: string): string | undefined => {
  const agent = hash.startsWith(prefix) ? decodeRouteParam(hash.slice(prefix.length)) : '';
  return isPortalAgentName(agent) ? agent : undefined;
};

/** Intercept only known query-free portal links and keep their destination for browser handoff. */
export function parseConnectionsPortalLink(
  url: URL
): { view: ConnectionsView; portalPath: string; agent?: string } | undefined {
  const portalPathname = connectionsPortalPathname(url);
  if (!portalPathname) return undefined;
  const pathname = portalPathname.replace(/\/$/, '');
  const { hash } = url;
  const portalPath = `${portalPathname}${hash}`;
  if (pathname === PORTAL_ROOT) {
    if (!hash) return { view: 'agents', portalPath };
    if (hash === MODELS_HASH) return { view: 'models', portalPath };
    const agent = agentFromHash(hash, AGENT_PREFIX);
    if (agent) {
      return { view: 'agents', portalPath: connectionsBrowserPath('agents', agent), agent };
    }
  }
  if (pathname === PORTAL_APPS_PATH && !hash) return { view: 'apps', portalPath };
  if (pathname === PORTAL_MODELS_PATH && !hash) return { view: 'models', portalPath };
  if (pathname === PORTAL_CONTACTS_PATH && !hash) return { view: 'contacts', portalPath };
  if (pathname === PORTAL_KEYS_PATH) {
    if (!hash) return { view: 'keys', portalPath };
    const agent = agentFromHash(hash, KEYS_AGENT_PREFIX);
    if (agent) return { view: 'keys', portalPath, agent };
  }
  return undefined;
}

/** Build the manual browser fallback using the standalone portal's section URLs. */
export function connectionsBrowserPath(view: ConnectionsView, agentName?: string): string {
  if (view === 'models') return `${PORTAL_PATH}${MODELS_HASH}`;
  if (view === 'contacts') return PORTAL_CONTACTS_PATH;
  if (view === 'apps') return PORTAL_APPS_PATH;
  const agent = agentName && isPortalAgentName(agentName) ? agentName : '';
  if (view === 'keys') return `${PORTAL_KEYS_PATH}${agent ? KEYS_AGENT_PREFIX + agent : ''}`;
  return view === 'agents' && agent ? `${PORTAL_PATH}${AGENT_PREFIX}${agent}` : PORTAL_PATH;
}

const isReadyMessage = (data: unknown): boolean =>
  typeof data === 'object' &&
  data !== null &&
  (data as { type?: unknown }).type === READY_MESSAGE_TYPE;

// Reopening a popup replaces its session without stopping other popups.
const activeSessions = new WeakMap<Window, () => void>();

/**
 * Opens the backend Connections portal and answers its ready message with a Matrix OpenID token.
 * Call it synchronously from a click handler so popup blockers allow the window.
 * The token is requested per ready message, so a portal reload after session expiry gets a fresh one.
 */
export function openConnectionsPortal({
  backendUrl,
  getOpenIdToken,
  next,
  portalPath,
  win = window,
  pollMs = DEFAULT_POLL_MS,
}: OpenConnectionsPortalOptions): 'opened' | 'blocked' {
  const backendOrigin = new URL(backendUrl).origin;
  const portal = new URL(portalPath ?? PORTAL_PATH, backendOrigin);
  const pathname = connectionsPortalPathname(portal);
  if (portal.origin !== backendOrigin || pathname === undefined) {
    throw new Error('Invalid Connections portal path');
  }
  portal.pathname = pathname;
  if (next) portal.searchParams.set('next', next);
  const portalUrl = portal.toString();

  // No `noopener`: the portal needs `window.opener` to ask for the token.
  // Reusing the window for a hash-only navigation would not restart sign-in.
  const target = win.open(portalUrl, portal.hash ? '' : PORTAL_WINDOW_NAME);
  if (!target) return 'blocked';

  activeSessions.get(target)?.();

  let stopped = false;
  const reply = async (): Promise<void> => {
    const proof = await getOpenIdToken(backendOrigin);
    // A token requested before the session ended must not reach a window another account may now own.
    if (stopped) return;
    // The backend origin as target origin makes the browser drop the token if the window navigated elsewhere.
    target.postMessage({ type: OPENID_MESSAGE_TYPE, openid_token: proof() }, backendOrigin);
  };

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== target || event.origin !== backendOrigin) return;
    if (!isReadyMessage(event.data)) return;
    // A failed token request sends nothing; the portal shows its own sign-in message.
    reply().catch((error: unknown) => {
      if (error instanceof ConnectionsGrantRevoked) stop();
    });
  };

  const stop = (): void => {
    stopped = true;
    win.removeEventListener('message', onMessage);
    clearInterval(interval);
    if (activeSessions.get(target) === stop) activeSessions.delete(target);
  };

  win.addEventListener('message', onMessage);
  const interval = setInterval(() => {
    if (target.closed) stop();
  }, pollMs);
  activeSessions.set(target, stop);

  return 'opened';
}

/**
 * Whether this page can hand a token to `backendUrl` by form post: a post from an HTTPS page to an HTTP backend
 * carries `Origin: null`, which the backend refuses, while the pop-up handshake still works there.
 */
export const connectionsHandoffSupported = (
  backendUrl: string,
  pageProtocol: string = window.location.protocol
): boolean => !(pageProtocol === 'https:' && new URL(backendUrl).protocol === 'http:');

/**
 * Signs the browser in to the backend's Connections portal and opens it in this tab, by posting `openidToken` as a
 * form: the browser sets the request's Origin, which the backend checks against the Chat origins it allows.
 * The token travels in the request body, never in a URL.
 * `returnTo` replaces this page's history entry first, so Back from the portal lands there instead of here.
 */
export function submitConnectionsHandoff(
  backendUrl: string,
  openidToken: IOpenIDToken,
  returnTo?: string,
  win: Window = window
): void {
  const doc = win.document;
  const form = doc.createElement('form');
  form.method = 'POST';
  form.action = new URL(HANDOFF_PATH, backendUrl).toString();
  const field = doc.createElement('input');
  field.type = 'hidden';
  field.name = 'openid_token';
  field.value = JSON.stringify(openidToken);
  form.append(field);
  doc.body.append(form);
  if (returnTo) win.history.replaceState(null, '', returnTo);
  form.submit();
}
