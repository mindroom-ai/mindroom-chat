import type { MindroomTransport } from '../../computer/mindroomTransport';
import { isRecord } from '../../lib/isRecord';
import {
  readMindroomJson,
  readMindroomResponse,
  STATUS_READ_TIMEOUTS,
} from '../../lib/mindroomHttp';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { parseMatrixToRoomEvent } from '../../matrix/matrix-to';
import { validTime } from '../../messages/reminders/api';

/** What the person is up to, until `expires_at`; `set_by_agent` is null when they said it themselves. */
export type PersonalStatus = {
  text: string;
  expires_at: string;
  set_by_agent: string | null;
  set_at: string;
  /** A matrix.to link to the message it was set from; null when the person set it in Chat. */
  source_url: string | null;
};
export type PersonalStatusInput = Pick<PersonalStatus, 'text' | 'expires_at'>;

/** `url` where the app reads it as a matrix.to link to a message, else null. */
const messageLink = (url: unknown): string | null =>
  typeof url === 'string' && url.startsWith('https://matrix.to/') && parseMatrixToRoomEvent(url)
    ? url
    : null;

const PATH = '/api/personal-status';

export function parsePersonalStatus(value: unknown): PersonalStatus | null {
  const status = isRecord(value) ? value.status : undefined;
  if (status === null) return null;
  if (isRecord(status)) {
    const { text, expires_at, set_by_agent, set_at, source_url } = status;
    if (
      typeof text === 'string' &&
      text &&
      validTime(expires_at) &&
      validTime(set_at) &&
      (set_by_agent === null || typeof set_by_agent === 'string')
    )
      return { text, expires_at, set_by_agent, set_at, source_url: messageLink(source_url) };
  }
  throw new Error('The server did not answer with a personal status.');
}

const send = (
  route: MindroomTransport,
  method: 'GET' | 'PUT' | 'DELETE',
  signal?: AbortSignal,
  input?: PersonalStatusInput
) =>
  readMindroomResponse(
    route,
    PATH,
    {
      ...STATUS_READ_TIMEOUTS,
      method,
      // Saving or clearing the same status twice leaves the same status.
      idempotent: true,
      signal,
      ...(input && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }),
    },
    async (response) => {
      if (!response.ok)
        throw new MindroomServerError(`MindRoom answered ${response.status}.`, response.status);
      return response.status === 204 ? null : parsePersonalStatus(await readMindroomJson(response));
    }
  );

/** The person's status, or `unsupported` from a server without the feature. */
export const readPersonalStatus = (route: MindroomTransport, signal?: AbortSignal) =>
  send(route, 'GET', signal).catch((error: unknown) => {
    if (error instanceof MindroomServerError && error.status === 404) return 'unsupported' as const;
    throw error;
  });

/** Saves a status as the person's own; null clears it. */
export const writePersonalStatus = (
  route: MindroomTransport,
  input: PersonalStatusInput | null,
  signal?: AbortSignal
) => send(route, input ? 'PUT' : 'DELETE', signal, input ?? undefined);
