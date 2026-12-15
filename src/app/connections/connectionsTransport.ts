import type { MatrixClient } from 'matrix-js-sdk';
import { combineAbortSignals } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import { cancelled, MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
import { requestAudienceOpenIdToken } from '../matrix/openidAudience';

const API_PATH = '/api/connections';
const SESSION_PATH = `${API_PATH}/session/token`;
let nextScopeKey = 0;

export type ConnectionsRequestInit = Pick<RequestInit, 'method' | 'headers' | 'signal'> & {
  body?: string;
};

type Session = { token: string; expiresAt: number };

function personalApiUrl(origin: string, path: string): URL {
  const url = new URL(path, origin);
  const pathname = decodeURIComponent(url.pathname);
  if (
    !path.startsWith(API_PATH) ||
    url.origin !== origin ||
    url.hash ||
    (pathname !== API_PATH && !pathname.startsWith(`${API_PATH}/`)) ||
    pathname === `${API_PATH}/session` ||
    pathname.startsWith(`${API_PATH}/session/`) ||
    pathname.split('/').includes('..') ||
    pathname.includes('\\')
  ) {
    throw new Error('Invalid personal Connections API path');
  }
  return url;
}

/** One disposable direct session for a previously chosen origin and Matrix client. */
export function createConnectionsTransport(
  mx: MatrixClient,
  origin: string,
  userId: string,
  isCurrent: () => boolean
) {
  const lifetime = new AbortController();
  const live = lifetime.signal;
  let session: Session | undefined;
  let exchange: Promise<Session> | undefined;
  let revoking = false;

  const assertCurrent = (signal = live) => {
    if (signal.aborted || !isCurrent()) throw cancelled();
  };
  const dispose = () => {
    session = undefined;
    lifetime.abort();
  };
  const authenticatedHeaders = (credential: Session, input?: HeadersInit): Headers => {
    const headers = new Headers(input);
    headers.delete('Cookie');
    headers.set('Authorization', `Bearer ${credential.token}`);
    headers.set('X-MindRoom-Connections-User', userId);
    return headers;
  };
  const send = (url: URL, init: ConnectionsRequestInit, signal = live) => {
    assertCurrent(signal);
    return untilAborted(
      fetch(url.href, {
        ...init,
        signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      }),
      signal
    );
  };
  const sessionUrl = new URL(SESSION_PATH, origin);

  const issue = async (): Promise<Session> => {
    assertCurrent();
    const token = await untilAborted(
      requestAudienceOpenIdToken(mx, origin, { requireBinding: true }),
      live
    );
    const now = Date.now();
    const response = await send(sessionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openid_token: token }),
    });
    if (!response.ok)
      throw new MindroomServerError('Could not start a Connections session.', response.status);
    const body: unknown = await untilAborted(response.json(), live);
    assertCurrent();
    if (
      !isRecord(body) ||
      body.matrix_user_id !== userId ||
      typeof body.token !== 'string' ||
      !/^\S+$/.test(body.token) ||
      typeof body.expires_in !== 'number' ||
      !Number.isSafeInteger(body.expires_in) ||
      body.expires_in <= 0
    ) {
      throw new Error('Invalid Connections session response');
    }
    session = { token: body.token, expiresAt: now + body.expires_in * 1000 };
    return session;
  };

  const credentialFor = () => {
    if (session && Date.now() < session.expiresAt) return Promise.resolve(session);
    exchange ??= issue().finally(() => {
      exchange = undefined;
    });
    return exchange;
  };

  return Object.freeze({
    scopeKey: ++nextScopeKey,
    origin,
    userId,
    dispose,
    /** Read the full response inside the scope, so a switch also cancels body consumption. */
    async request<T>(
      path: string,
      init: ConnectionsRequestInit,
      read: (response: Response) => Promise<T>
    ): Promise<T> {
      const url = personalApiUrl(origin, path);
      const request = { ...init, headers: new Headers(init.headers) };
      const { signal, cleanup } = combineAbortSignals(live, init.signal);
      try {
        assertCurrent(signal);
        if (revoking) throw cancelled();
        const credential = await untilAborted(credentialFor(), signal);
        if (revoking) throw cancelled();
        if (credential.expiresAt <= Date.now())
          throw new MindroomServerError('Connections session expired.', 401);
        const response = await send(
          url,
          { ...request, headers: authenticatedHeaders(credential, request.headers) },
          signal
        );
        assertCurrent(signal);
        // A later user action can sign in again. This operation is never replayed.
        if (response.status === 401 && session === credential) session = undefined;
        const result = await untilAborted(read(response), signal);
        assertCurrent(signal);
        if (revoking) throw cancelled();
        return result;
      } finally {
        cleanup();
      }
    },
    /** Explicit sign-out while still on this scope. A switch only disposes locally. */
    async revoke(): Promise<void> {
      assertCurrent();
      if (revoking) return;
      revoking = true;
      try {
        if (!session || session.expiresAt <= Date.now()) return;
        const response = await send(sessionUrl, {
          method: 'DELETE',
          headers: authenticatedHeaders(session),
        });
        assertCurrent();
        if (response.status !== 204)
          throw new MindroomServerError(
            'Could not revoke the Connections session.',
            response.status
          );
      } finally {
        dispose();
      }
    },
  });
}

export type ConnectionsTransport = ReturnType<typeof createConnectionsTransport>;
