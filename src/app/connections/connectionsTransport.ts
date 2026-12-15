import type { MatrixClient } from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import { DEFAULT_TIMEOUT_MS, isMindroomRead } from '../lib/mindroomHttp';
import {
  cancelled,
  isMindroomAbort,
  MindroomServerError,
  untilAborted,
} from '../lib/mindroomRequestError';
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
  const sessionUrl = new URL(SESSION_PATH, origin);
  const lifetime = new AbortController();
  const live = lifetime.signal;
  let session: Session | undefined;
  let exchange: Promise<Session> | undefined;

  const assertCurrent = (signal: AbortSignal) => {
    if (signal.aborted || !isCurrent()) throw cancelled();
  };
  const dispose = () => {
    const credential = session;
    session = undefined;
    lifetime.abort();
    if (!credential) return;
    // Layout cleanup can run before the new trust config is published.
    queueMicrotask(() => {
      if (credential.expiresAt <= Date.now() || !isCurrent()) return;
      void fetch(sessionUrl.href, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${credential.token}`,
          'X-MindRoom-Connections-User': userId,
        },
        credentials: 'omit',
        redirect: 'error',
      }).catch(() => undefined);
    });
  };
  const send = (url: URL, init: ConnectionsRequestInit, signal: AbortSignal) => {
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

  const issue = async (signal: AbortSignal): Promise<Session> => {
    assertCurrent(signal);
    const token = await untilAborted(
      requestAudienceOpenIdToken(mx, origin, { requireBinding: true, signal }),
      signal
    );
    const now = Date.now();
    const response = await send(
      sessionUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openid_token: token }),
      },
      signal
    );
    if (!response.ok)
      throw new MindroomServerError('Could not start a Connections session.', response.status);
    const body: unknown = await untilAborted(response.json(), signal);
    assertCurrent(signal);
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
    if (!exchange) {
      // The exchange belongs to the scope, not to any of its waiting callers.
      const deadline = abortDeadline(DEFAULT_TIMEOUT_MS, live);
      exchange = issue(deadline.signal).finally(() => {
        deadline.stop();
        exchange = undefined;
      });
    }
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
      const isOAuthCompletion =
        url.pathname === `${API_PATH}/oauth/complete` && request.method?.toUpperCase() === 'POST';
      const { signal: caller, cleanup } = combineAbortSignals(live, init.signal);
      let deadline: ReturnType<typeof abortDeadline> | undefined;
      let response: Response | undefined;
      const completionWireFailure = (error: unknown): never => {
        assertCurrent(caller);
        if (deadline?.expired() || error instanceof TypeError) {
          throw new Error(
            'Could not confirm whether the account connected. Check connection status before trying again.',
            { cause: error }
          );
        }
        throw error;
      };
      try {
        assertCurrent(caller);
        const credential = await untilAborted(credentialFor(), caller);
        request.headers.delete('Cookie');
        request.headers.set('X-MindRoom-Connections-User', userId);
        const isRead = isMindroomRead(request.method);
        if (isOAuthCompletion || (url.pathname === `${API_PATH}/me` && isRead))
          deadline = abortDeadline(DEFAULT_TIMEOUT_MS, caller);
        const signal = deadline?.signal ?? caller;
        const sendWithSession = async (credential: Session) => {
          if (credential.expiresAt <= Date.now())
            throw new MindroomServerError('Connections session expired.', 401);
          const headers = new Headers(request.headers);
          headers.set('Authorization', `Bearer ${credential.token}`);
          const sent = send(url, { ...request, headers }, signal);
          const response = await (isOAuthCompletion ? sent.catch(completionWireFailure) : sent);
          assertCurrent(signal);
          if (response.status === 401 && session === credential) session = undefined;
          return response;
        };
        response = await sendWithSession(credential);
        // Only the backend's stale-session challenge permits a read replay, not an account refusal.
        if (
          isRead &&
          response.status === 401 &&
          response.headers.get('WWW-Authenticate')?.toLowerCase() === 'bearer'
        ) {
          assertCurrent(signal);
          response = await sendWithSession(await untilAborted(credentialFor(), signal));
        }
        assertCurrent(signal);
        if (isOAuthCompletion && response.ok && response.body) {
          // The workspace's JSON reader hides body I/O errors behind a parse error.
          const body = await untilAborted(response.arrayBuffer(), signal).catch(
            completionWireFailure
          );
          response = new Response(body, response);
        }
        const result = await untilAborted(read(response), signal);
        assertCurrent(signal);
        return result;
      } catch (error) {
        if (isOAuthCompletion) {
          assertCurrent(caller);
          if (deadline?.expired() && isMindroomAbort(error) && response && !response.ok) {
            throw new MindroomServerError(
              `MindRoom answered ${response.status} to ${url.pathname}.`,
              response.status
            );
          }
        }
        throw error;
      } finally {
        deadline?.stop();
        cleanup();
      }
    },
  });
}

export type ConnectionsTransport = ReturnType<typeof createConnectionsTransport>;
