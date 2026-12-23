import {
  calculateRetryBackoff,
  createClient,
  EventType,
  MatrixScheduler,
  TokenRefreshError,
  type ICreateClientOpts,
  type ISendEventResponse,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { traceDeepDiagnosticFetch } from '../../diagnostics/deepTrace';
import { matchesEnum } from '../../lib/matchesEnum';
import { observeActiveRunsSync } from '../protocol/activeRunsContract';
import { MINDROOM_THREAD_LINK } from '../protocol/threadLinks';
import { bindHomeserverReachability, createHomeserverReachability } from './homeserverReachability';
import { bindSyncStallWatch, createSyncStallWatch } from './syncStall';
import { getCloudflareAccessToken } from '../../native/cloudflareAccess';

type RuntimeLocation = {
  origin: string;
};

const getRuntimeOrigin = (): string | undefined => {
  if (typeof globalThis === 'undefined') return undefined;
  const { location } = globalThis as { location?: RuntimeLocation };
  if (!location?.origin) return undefined;
  return location.origin;
};

const resolveRequestUrl = (input: Parameters<typeof fetch>[0]): URL | null => {
  try {
    if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
    if (input instanceof URL) return input;
    return new URL(String(input), getRuntimeOrigin());
  } catch {
    return null;
  }
};

const isSameOriginRequest = (input: Parameters<typeof fetch>[0]): boolean => {
  const origin = getRuntimeOrigin();
  if (!origin) return false;
  const url = resolveRequestUrl(input);
  if (!url) return false;
  return url.origin === origin;
};

// A server behind Cloudflare Access needs its Access token on every request. Fetch would
// carry this header across a redirect to another origin, so such requests do not follow one.
export const withCloudflareAccessToken = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
): RequestInit | undefined => {
  const url = resolveRequestUrl(input);
  const token = url ? getCloudflareAccessToken(url) : undefined;
  if (!token) return init;
  const headers = new Headers(init?.headers);
  headers.set('cf-access-token', token);
  return { ...init, headers, redirect: 'error' };
};

export const createMatrixFetchFn =
  (baseFetch: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch =>
  (input, init) => {
    const requestInit = withCloudflareAccessToken(input, init);
    return !isSameOriginRequest(input)
      ? traceDeepDiagnosticFetch(baseFetch, input, requestInit)
      : traceDeepDiagnosticFetch(baseFetch, input, {
          ...requestInit,
          credentials: 'include',
        });
  };

const MESSAGE_RETRY_WINDOW_MS = 60_000;
const DEFAULT_RING_RETRY_WINDOW_MS = 30_000;
const queuedAt = new WeakMap<MatrixEvent, number>();

const isRingNotification = (event: MatrixEvent): boolean =>
  matchesEnum(event.getType(), EventType.RTCNotification) &&
  event.getContent().notification_type === 'ring';

const ringRetryBounds = (
  event: MatrixEvent,
  startedAt: number
): { startMs: number; windowMs: number; ring: boolean } => {
  if (!isRingNotification(event)) {
    return { startMs: startedAt, windowMs: MESSAGE_RETRY_WINDOW_MS, ring: false };
  }
  const content = event.getContent();
  const lifetime = content.lifetime;
  const windowMs =
    typeof lifetime === 'number' && Number.isFinite(lifetime) && lifetime > 0
      ? Math.min(lifetime, MESSAGE_RETRY_WINDOW_MS)
      : DEFAULT_RING_RETRY_WINDOW_MS;
  const senderTs = content.sender_ts;
  const startMs =
    typeof senderTs === 'number' && Number.isFinite(senderTs)
      ? Math.min(senderTs, startedAt)
      : startedAt;
  return { startMs, windowMs, ring: true };
};

const isPastRetryWindow = (event: MatrixEvent | null, delayMs = 0): boolean => {
  const startedAt = event ? queuedAt.get(event) : undefined;
  if (startedAt === undefined || !event) return false;
  const { startMs, windowMs, ring } = ringRetryBounds(event, startedAt);
  const elapsed = Date.now() + delayMs - startMs;
  return ring ? elapsed >= windowMs : elapsed > windowMs;
};

const retryMessageSend: MatrixScheduler['retryAlgorithm'] = (event, attempts, err) => {
  // The scheduler now also handles encryption and local echo validation. Neither should back off.
  const delayMs =
    err instanceof TokenRefreshError
      ? calculateRetryBackoff(err, attempts, true)
      : MatrixScheduler.RETRY_BACKOFF_RATELIMIT_AND_CONNECTION_ERRORS(event, attempts, err);
  return delayMs >= 0 && !isPastRetryWindow(event, delayMs) ? delayMs : -1;
};

const transactionQueueName = (event: MatrixEvent, name: string): string => {
  const key = event.getTxnId() ?? event.getId();
  return key ? `${name}:${key}` : name;
};

// Isolate each ring and link marker (getType sees the clear type after encryption) so a slow
// or rejected send cannot stall or clear the shared message queue.
const queueMessageSend: MatrixScheduler['queueAlgorithm'] = (event) => {
  if (isRingNotification(event)) return transactionQueueName(event, 'call-ring');
  if (event.getType() === MINDROOM_THREAD_LINK) return transactionQueueName(event, 'thread-link');
  return MatrixScheduler.QUEUE_MESSAGES(event);
};

// Receiving the server's copy through /sync clears the local echo's status.
const isConfirmedBySync = (event: MatrixEvent): boolean => event.status === null;

/**
 * The SDK's default scheduler retries server errors but marks a message unsent on its
 * first network error, so a brief connection drop failed it for good. This one also retries
 * connection errors with the same backoff (2, 4, 8 and 16 s, same transaction ID), but a
 * message is only sent within a minute of being queued, also behind a slow message or when
 * iOS suspends the app: a message such as "stop" must not reach an agent long after it
 * was sent.
 */
class MessageSendScheduler extends MatrixScheduler {
  public constructor() {
    super(retryMessageSend, queueMessageSend);
  }

  // Runs once for each send and each user retry; automatic retries do not queue again.
  public override queueEvent(event: MatrixEvent): Promise<ISendEventResponse> | null {
    const queued = super.queueEvent(event);
    if (queued) queuedAt.set(event, Date.now());
    return queued;
  }

  public override setProcessFunction(
    send: (event: MatrixEvent) => Promise<ISendEventResponse>
  ): void {
    super.setProcessFunction(async (event) => {
      // The server's copy can arrive through /sync while a retry waits or a request is in
      // flight, when an earlier attempt arrived but its response was lost. Treat the event as
      // sent: the SDK would otherwise fail to mark it as sending again, or give up on it and
      // reject the messages queued behind it.
      if (isConfirmedBySync(event)) return { event_id: event.getId()! };
      if (isPastRetryWindow(event)) throw new Error('The message retry window has passed.');
      try {
        return await send(event);
      } catch (error) {
        if (isConfirmedBySync(event)) return { event_id: event.getId()! };
        throw error;
      }
    });
  }
}

export const createMatrixClient = (options: ICreateClientOpts) => {
  const syncStall = createSyncStallWatch(createMatrixFetchFn(options.fetchFn ?? globalThis.fetch));
  const reachability = createHomeserverReachability(syncStall.fetchFn, options.baseUrl);
  const mx = createClient({
    ...options,
    fetchFn: reachability.fetchFn,
    scheduler: options.scheduler ?? new MessageSendScheduler(),
  });
  bindHomeserverReachability(mx, reachability);
  bindSyncStallWatch(mx, syncStall);
  if (options.store && options.accessToken) observeActiveRunsSync(mx);
  return mx;
};
