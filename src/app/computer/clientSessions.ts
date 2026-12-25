import { ConnectionError, HTTPError, type IOpenIDToken, type MatrixClient } from 'matrix-js-sdk';
import {
  cancelled,
  isMindroomAbort,
  MindroomServerError,
  noAnswer,
  untilAborted,
} from '../lib/mindroomRequestError';
import { assertDispatchAuthorized, type DispatchAuthority } from '../lib/mindroomHttp';
import { isMindroomRead } from '../lib/isMindroomRead';
import { requestAudienceOpenIdToken } from '../matrix/openidAudience';
import { disposeMindroomTransports } from './mindroomTransportLifecycle';
import { configuredComputerServiceOrigins } from './computerServiceSettings';

const SESSIONS_PATH = '/api/client-sessions';
/** A session is renewed this long before the server lets it run out. */
const SESSION_RENEW_MARGIN_MS = 60_000;
/** Signing in (the token and the exchange) gives up after this long; the next request tries again. */
const SIGN_IN_TIMEOUT_MS = 15_000;
const SIGN_IN_TIMED_OUT = Symbol('client session deadline');
/** Sign-out waits this long at most for what must reach the server before it ends the session. */
const LAST_REQUESTS_WAIT_MS = 3_000;
/** A websocket offers this subprotocol, and this one followed by `.<session token>`. */
const SESSION_PROTOCOL = 'mindroom-session';
/** A websocket closes with this code once its session ends. */
const SESSION_ENDED = 4401;

/** A transport failure or deadline, not merely a status-0 error. */
export class ClientSessionConnectivityError extends MindroomServerError {
  constructor(message: string) {
    super(message, 0);
  }
}

/**
 * A homeserver that could not be asked, or failed (also with a proxy's page that is not JSON), may
 * answer later. One that refused for good, such as one that does not bind tokens to their audience,
 * never lets MindRoom sign this person in.
 */
export const tokenError = (error: unknown): MindroomServerError => {
  if (error instanceof MindroomServerError) return error;
  if (error instanceof ConnectionError)
    return new ClientSessionConnectivityError('The homeserver could not give a sign-in token.');
  if (error instanceof HTTPError) return noAnswer('The homeserver could not give a sign-in token.');
  return new MindroomServerError('The homeserver will not sign in to MindRoom.', 403);
};

type ClientSession = { token: string; expiresAt: number };

const signInRefusal = (status: number, body?: unknown) =>
  new MindroomServerError(`MindRoom refused the sign-in (${status}).`, status, body);

/** `init`'s headers with the session as bearer, asking for JSON unless they ask for other. */
const bearer = (init: RequestInit, session: ClientSession): Headers => {
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  headers.set('Authorization', `Bearer ${session.token}`);
  return headers;
};

type ClientSessionsOptions = {
  /** The MindRoom server's origin. */
  apiUrl: string;
  /** A Matrix OpenID token bound to `apiUrl`. */
  getOpenIdToken: () => Promise<IOpenIDToken>;
  request?: typeof fetch;
};

/**
 * The signed-in person's client session with one MindRoom server (`POST /api/client-sessions`, for
 * a Matrix OpenID token), which its client routes and plugin routes take as bearer; no cookies go
 * with any request. MindRoom keeps a session for an hour, in memory, and eight per user.
 */
export class ClientSessions {
  readonly apiUrl: string;

  private readonly getOpenIdToken: () => Promise<IOpenIDToken>;

  private readonly request: typeof fetch;

  private session?: ClientSession;

  private signingIn?: {
    stop: AbortController;
    promise: Promise<ClientSession>;
    authorities: Set<DispatchAuthority | undefined>;
    refusal?: number;
  };

  /** The session a websocket offered and that closed before it opened, which may have ended. */
  private unverified?: ClientSession;

  /** What must reach the server with the session before sign-out ends it, such as a call's leave. */
  private readonly lastRequests = new Set<() => Promise<unknown>>();

  /** The sessions it signed in for that the server may still accept, all of which sign-out ends. */
  private readonly issued = new Set<ClientSession>();

  /** Sign-out ended its sessions: it signs in no more, and ends one a sign-in still brings. */
  private revoked = false;

  constructor({ apiUrl, getOpenIdToken, request }: ClientSessionsOptions) {
    this.apiUrl = apiUrl;
    this.getOpenIdToken = getOpenIdToken;
    this.request = request ?? ((input, init) => fetch(input, init));
  }

  /** `path` on this server; one that leads to another origin throws, so the session never leaves. */
  private url(path: string): URL {
    const url = new URL(path, this.apiUrl);
    if (url.origin !== this.apiUrl) {
      throw new TypeError(`${path} is not on the MindRoom server ${this.apiUrl}.`);
    }
    return url;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    if (init.signal?.aborted) throw cancelled();
    try {
      return await untilAborted(
        this.request(url, { ...init, credentials: 'omit', cache: 'no-store' }),
        init.signal ?? undefined
      );
    } catch (error) {
      if (init.signal?.aborted || isMindroomAbort(error)) throw cancelled();
      throw new ClientSessionConnectivityError('MindRoom could not be reached.');
    }
  }

  probe(path: string, init: RequestInit): Promise<Response> {
    return this.fetch(this.url(path).href, { ...init, headers: { Accept: 'application/json' } });
  }

  abortPendingSignIn(): void {
    const pending = this.signingIn;
    this.signingIn = undefined;
    pending?.stop.abort();
  }

  private async signIn(
    stop: AbortController,
    onRefusal: (status: number) => void,
    authorize: DispatchAuthority
  ): Promise<ClientSession> {
    const timer = setTimeout(() => stop.abort(SIGN_IN_TIMED_OUT), SIGN_IN_TIMEOUT_MS);
    try {
      return await this.exchange(stop.signal, onRefusal, authorize);
    } catch (error) {
      if (stop.signal.aborted && isMindroomAbort(error)) {
        if (stop.signal.reason === SIGN_IN_TIMED_OUT)
          throw new ClientSessionConnectivityError('MindRoom sign-in timed out.');
        throw noAnswer('MindRoom sign-in cancelled.');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async exchange(
    signal: AbortSignal,
    onRefusal: (status: number) => void,
    authorize: DispatchAuthority
  ): Promise<ClientSession> {
    const openIdToken = await untilAborted(this.getOpenIdToken(), signal).catch(
      (error: unknown) => {
        throw tokenError(error);
      }
    );
    assertDispatchAuthorized(authorize);
    const response = await this.fetch(`${this.apiUrl}${SESSIONS_PATH}`, {
      method: 'POST',
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ openid_token: openIdToken }),
      signal,
    });
    if (!response.ok) onRefusal(response.status);
    const body = (await untilAborted(response.json(), signal).catch((error: unknown) => {
      if (response.ok && isMindroomAbort(error)) throw error;
      return undefined;
    })) as { session_token?: unknown; expires_at?: unknown } | undefined;
    if (!response.ok) throw signInRefusal(response.status, body);
    if (typeof body?.session_token !== 'string' || typeof body.expires_at !== 'number') {
      throw noAnswer('MindRoom answered the sign-in without a session.');
    }
    return { token: body.session_token, expiresAt: body.expires_at * 1000 };
  }

  /**
   * The session to send, signing in when there is none or it is about to run out. Requests at the
   * same time share one sign-in; a failed one is not kept, so the next request signs in again.
   */
  private currentSession(
    signal?: AbortSignal,
    authorize?: DispatchAuthority
  ): Promise<ClientSession> {
    assertDispatchAuthorized(authorize);
    if (this.revoked) return Promise.reject(noAnswer('Signed out of MindRoom.'));
    if (this.session && this.session.expiresAt - SESSION_RENEW_MARGIN_MS > Date.now()) {
      return Promise.resolve(this.session);
    }
    // Before a sign-in starts that no one would wait for.
    if (signal?.aborted) return Promise.reject(cancelled());
    this.session = undefined;
    const authority = authorize && (() => !signal?.aborted && authorize());
    if (!this.signingIn) {
      const stop = new AbortController();
      const authorities = new Set([authority]);
      const pending: NonNullable<ClientSessions['signingIn']> = {
        stop,
        authorities,
        // A revoked deployment caller must not block other users of the same sign-in.
        promise: this.signIn(
          stop,
          (status) => {
            pending.refusal = status;
          },
          () => [...authorities].some((allowed) => !allowed || allowed())
        )
          .then((session) => {
            if (stop.signal.aborted || this.revoked) {
              void this.sendNow(SESSIONS_PATH, { method: 'DELETE' }, session);
              throw noAnswer(
                stop.signal.aborted ? 'MindRoom sign-in cancelled.' : 'Signed out of MindRoom.'
              );
            }
            this.issued.forEach((old) => {
              if (old.expiresAt <= Date.now()) this.issued.delete(old);
            });
            this.issued.add(session);
            this.session = session;
            return session;
          })
          .finally(() => {
            if (this.signingIn === pending) this.signingIn = undefined;
          }),
      };
      this.signingIn = pending;
    }
    const signingIn = this.signingIn;
    signingIn.authorities.add(authority);
    return untilAborted(signingIn.promise, signal).catch((error: unknown) => {
      // A waiter can time out reading the diagnostic body after receiving a refusal.
      if (signal?.aborted && signingIn.refusal !== undefined)
        throw signInRefusal(signingIn.refusal);
      throw error;
    });
  }

  /**
   * Sends `path`, such as `/api/plugins`, with the session as bearer and resolves with the answer.
   * A refused session signs in again and sends once more. Rejects with `MindroomServerError` when
   * there is no answer or the sign-in fails, and with a `TypeError` before sending anything when
   * `path` leads to another origin.
   */
  async send(
    path: string,
    init: RequestInit = {},
    onSignInFailure?: () => void,
    authorize?: DispatchAuthority,
    policy?: { retryUnauthorized?: boolean; awaitingResponse?: (waiting: boolean) => void }
  ): Promise<Response> {
    const url = this.url(path).href;
    for (let attempt = 0; ; attempt += 1) {
      if (init.signal?.aborted) throw cancelled();
      let session: ClientSession;
      try {
        session = await this.currentSession(init.signal ?? undefined, authorize);
      } catch (error) {
        // After any target dispatch the transport must not choose another carrier for a mutation.
        if (attempt === 0) onSignInFailure?.();
        throw error;
      }
      if (init.signal?.aborted) throw cancelled();
      assertDispatchAuthorized(authorize);
      let response: Response;
      try {
        policy?.awaitingResponse?.(true);
        response = await this.fetch(url, {
          ...init,
          ...(authorize ? { redirect: 'error' } : {}),
          headers: bearer(init, session),
        });
      } catch (error) {
        if (isMindroomAbort(error) && !isMindroomRead(init.method ?? 'GET')) throw cancelled(true);
        throw error;
      }
      policy?.awaitingResponse?.(false);
      if (response.status !== 401 || attempt > 0) return response;
      this.forget(session);
      if (policy?.retryUnauthorized === false) return response;
    }
  }

  /** Drops a session the server refused or ended, so the next request signs in again. */
  private forget(session: ClientSession): void {
    this.issued.delete(session);
    if (this.session === session) this.session = undefined;
  }

  /**
   * The session's token, for a request `send` cannot make, signing in when there is none or it is
   * about to run out. `refused`: a token the server answered 401, which is dropped first if still
   * held, so a new sign-in replaces it. Rejects as `send` does when the sign-in fails.
   */
  async token(
    { signal, refused }: { signal?: AbortSignal; refused?: string } = {},
    onSignIn?: () => void,
    authorize?: DispatchAuthority
  ): Promise<string> {
    assertDispatchAuthorized(authorize);
    if (this.session && this.session.token === refused) this.forget(this.session);
    const cached = this.session;
    const session = await this.currentSession(signal, authorize);
    if (cached !== session) onSignIn?.();
    return session.token;
  }

  /**
   * Sends `path` at once with the session already held (or `session`), for a page that goes away:
   * the request outlives the page, and its failure is ignored. Without a session, or once it has
   * run out, nothing is sent, as there is no time to sign in.
   */
  sendNow(path: string, init: RequestInit, session = this.session): Promise<void> {
    return this.trySendNow(path, init, session) ?? Promise.resolve();
  }

  trySendNow(path: string, init: RequestInit, session = this.session): Promise<void> | undefined {
    if (!session || session.expiresAt <= Date.now()) return undefined;
    const headers = bearer(init, session);
    return this.fetch(this.url(path).href, { ...init, keepalive: true, headers }).then(
      () => undefined,
      () => undefined
    );
  }

  /**
   * Has sign-out run `send` before it ends the session, which `send` then still has; the function
   * returned takes it back.
   */
  beforeRevoke(send: () => Promise<unknown>): () => void {
    this.lastRequests.add(send);
    return () => {
      this.lastRequests.delete(send);
    };
  }

  /**
   * Ends every session it signed in for that may still be live, as at sign-out, once what
   * `beforeRevoke` asked for and a sign-in on its way were answered (3 seconds at most): the server
   * refuses their tokens from then on.
   */
  async revoke(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      // A sign-in on its way gives the session to end.
      Promise.allSettled([
        this.signingIn?.promise,
        ...[...this.lastRequests].map(async (send) => send()),
      ]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, LAST_REQUESTS_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    this.revoked = true;
    this.issued.forEach((session) => {
      void this.sendNow(SESSIONS_PATH, { method: 'DELETE' }, session);
    });
    this.issued.clear();
    this.session = undefined;
  }

  /**
   * Opens a websocket to `path` (`wss:` or `ws:`) that offers the session as MindRoom's plugin
   * websockets take it. Once the server ends the session (close code 4401) the next request signs
   * in again. A refused handshake reaches the browser only as a socket that closes before it
   * opens, also for a session that ended, so the next socket asks `GET /api/plugins` first, which
   * signs in again only on a 401: a refused origin or membership never ends the user's other
   * sessions through repeated sign-ins.
   */
  async openSocket(
    path: string,
    signal?: AbortSignal,
    authorize?: DispatchAuthority
  ): Promise<WebSocket> {
    if (signal?.aborted) throw cancelled();
    assertDispatchAuthorized(authorize);
    const url = this.url(path);
    if (this.session && this.session === this.unverified) {
      this.unverified = undefined;
      await this.send('/api/plugins', { signal }, undefined, authorize).catch(() => undefined);
      if (signal?.aborted) throw cancelled();
    }
    const session = await this.currentSession(signal, authorize);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (signal?.aborted) throw cancelled();
    assertDispatchAuthorized(authorize);
    const socket = new WebSocket(url, [SESSION_PROTOCOL, `${SESSION_PROTOCOL}.${session.token}`]);
    let opened = false;
    socket.addEventListener('open', () => {
      opened = true;
    });
    socket.addEventListener('close', ({ code }) => {
      if (code === SESSION_ENDED) this.forget(session);
      else if (!opened && this.session === session) this.unverified = session;
    });
    return socket;
  }
}

/** Each account's sessions, one per server URL. */
const shared = new WeakMap<MatrixClient, Map<string, ClientSessions>>();

/**
 * The account's client session with the MindRoom server at `apiUrl`, shared by every caller that
 * passes the same `apiUrl`. Each sign-in asks for a token the homeserver binds unless the server is
 * configured at that moment.
 */
export const clientSessions = (mx: MatrixClient, apiUrl: string): ClientSessions => {
  const servers = shared.get(mx) ?? new Map<string, ClientSessions>();
  shared.set(mx, servers);
  const sessions =
    servers.get(apiUrl) ??
    new ClientSessions({
      apiUrl,
      getOpenIdToken: () =>
        requestAudienceOpenIdToken(mx, apiUrl, {
          requireBinding: !configuredComputerServiceOrigins(mx.getUserId() ?? '').includes(apiUrl),
        }),
    });
  servers.set(apiUrl, sessions);
  return sessions;
};

/** Ends every client session the account holds, as at sign-out. */
export const revokeClientSessions = async (mx: MatrixClient): Promise<void> => {
  disposeMindroomTransports(mx);
  await Promise.all([...(shared.get(mx)?.values() ?? [])].map((sessions) => sessions.revoke()));
};

export { isMindroomAbort, MindroomServerError, untilAborted } from '../lib/mindroomRequestError';
