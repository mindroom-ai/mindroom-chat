import { isRecord } from './isRecord';

/**
 * A request to a MindRoom server that it refused (`status`, with its parsed `body`), or that got no
 * answer (status 0).
 */
export class MindroomServerError extends Error {
  readonly status: number;

  readonly body?: unknown;

  readonly outcomeUnknown?: boolean;

  constructor(
    message: string,
    status: number,
    body?: unknown,
    options?: { outcomeUnknown?: boolean }
  ) {
    super(message);
    this.name = 'MindroomServerError';
    this.status = status;
    this.body = body;
    this.outcomeUnknown = options?.outcomeUnknown;
  }
}

/** A discovery window ended without a usable authenticated Matrix HTTP peer. */
export class MatrixHttpDiscoveryError extends MindroomServerError {
  constructor() {
    super('No trusted MindRoom Matrix HTTP peer answered.', 0);
  }
}

export const noAnswer = (message: string) => new MindroomServerError(message, 0);
export const isMindroomAbort = (error: unknown) => isRecord(error) && error.name === 'AbortError';

export const cancelled = (outcomeUnknown?: boolean) => {
  const error = new MindroomServerError('MindRoom request cancelled.', 0, undefined, {
    outcomeUnknown,
  });
  error.name = 'AbortError';
  return error;
};

/** Rejects as soon as `signal` aborts, for steps that cannot be cancelled themselves. */
export const untilAborted = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
};
