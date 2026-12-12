import type { MindroomTransport } from '../../computer/mindroomTransport';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { isRecord } from '../../lib/isRecord';
import type { MindroomRequestInit } from '../../lib/mindroomHttp';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import {
  RoomFilesError,
  type EntryInfo,
  type EntryContentResponse,
  type PaginatedEntries,
  type PaginatedTrash,
  type PaginatedVersions,
  type RawTicketResponse,
  type RoomFilesStatus,
  type TrashedEntryInfo,
} from './types';

const TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 120_000;
export const DOWNLOAD_TYPE = 'application/octet-stream';

type Query = Record<string, string | number | null | undefined>;
const withQuery = (path: string, query: Query) => {
  const params = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value != null) params.set(key, String(value));
  });
  const serialized = params.toString();
  return serialized ? `${path}?${serialized}` : path;
};

// Keep the optional media type within the server's grammar and byte limit.
const mimeName = '[a-z0-9][a-z0-9!#$&.^_+-]{0,126}';
const mimeToken = "[a-z0-9!#$%&'*+.^_`|~-]+";
const mimeQuoted = String.raw`"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\t\x20-\x7e])*"`;
const mimePattern = new RegExp(
  `^${mimeName}/${mimeName}(?:[ \\t]*;[ \\t]*${mimeToken}=(?:${mimeToken}|${mimeQuoted}))*$(?![\\s\\S])`,
  'i'
);
const uploadMime = (file: File) =>
  file.type.length <= 255 && mimePattern.test(file.type) ? file.type : undefined;

const responseError = (status: number, body: unknown, outcomeUnknown?: boolean) => {
  const { code, detail, ...extra } = isRecord(body) ? body : { detail: body };
  return new RoomFilesError(
    status,
    typeof code === 'string' ? code : undefined,
    detail,
    extra,
    outcomeUnknown
  );
};

export const buildRawUrl = (origin: string, roomId: string, id: string, ticket: string) =>
  new URL(
    withQuery(
      `/api/rooms/${encodeURIComponent(roomId)}/files/entries/${encodeURIComponent(id)}/raw`,
      { ticket }
    ),
    origin
  ).href;

export function decodeInlineContent({
  content,
  encoding,
}: Pick<EntryContentResponse, 'content' | 'encoding'>) {
  try {
    const text =
      encoding === 'utf-8'
        ? content
        : new TextDecoder('utf-8', { fatal: true }).decode(
            Uint8Array.from(atob(content), (character) => character.charCodeAt(0))
          );
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

type Destination = { parent_id?: string | null; name?: string };
type RestoreOptions = Destination & { on_conflict?: 'fail' | 'rename' };

export function roomFilesApi(
  transport: Pick<MindroomTransport, 'directOrigin' | 'request'>,
  roomId: string,
  guard: () => void = () => undefined,
  onError: (error: RoomFilesError) => void = () => undefined
) {
  const base = `/api/rooms/${encodeURIComponent(roomId)}/files`;
  const entry = (id: string) => `/entries/${encodeURIComponent(id)}`;
  const trash = (id: string) => `/trash/${encodeURIComponent(id)}`;
  const version = (id: string, number: number) =>
    `${entry(id)}/versions/${encodeURIComponent(number)}`;
  const origin = transport.directOrigin;
  if (!origin) throw new RoomFilesError(0);

  const guarded = async <T>(signal: AbortSignal, mode: 'direct' | 'raw', run: () => Promise<T>) => {
    try {
      if (signal.aborted) throw new RoomFilesError(0);
      guard();
      return await run();
    } catch (error) {
      const failure =
        mode === 'direct' && error instanceof MindroomServerError
          ? responseError(error.status, error.body, error.outcomeUnknown)
          : error instanceof RoomFilesError
            ? error
            : new RoomFilesError(0);
      if (!signal.aborted) onError(failure);
      throw failure;
    }
  };
  const request = <T>(path: string, signal: AbortSignal, init?: MindroomRequestInit) =>
    guarded(signal, 'direct', () =>
      transport.request<T>(`${base}${path}`, {
        timeoutMs: TIMEOUT_MS,
        ...init,
        signal,
        carrier: 'direct',
      })
    );
  const json = <T>(path: string, method: string, body: object, signal: AbortSignal) =>
    request<T>(path, signal, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const upload = (method: string, path: string, file: File, signal: AbortSignal) =>
    request<EntryInfo>(path, signal, { method, body: file, timeoutMs: TRANSFER_TIMEOUT_MS });

  const mintRawTicket = (id: string, versionNumber: number, signal: AbortSignal) =>
    json<RawTicketResponse>(
      `${entry(id)}/raw-ticket`,
      'POST',
      { version_number: versionNumber },
      signal
    );
  const rawUrl = (id: string, ticket: string) => buildRawUrl(origin, roomId, id, ticket);

  // A raw URL is ticket-authenticated, not a bearer transport request. Never propagate fetch
  // errors containing the URL, and never follow a redirect with the signed credential.
  const fetchBytes = async (
    id: string,
    versionNumber: number,
    size: number,
    signal: AbortSignal
  ) => {
    const { ticket } = await mintRawTicket(id, versionNumber, signal);
    const deadline = abortDeadline(TRANSFER_TIMEOUT_MS, signal);
    try {
      return await guarded(signal, 'raw', async () => {
        const response = await fetch(rawUrl(id, ticket), {
          signal: deadline.signal,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        });
        if (!response.ok) {
          const body: unknown = await response.json().catch(() => undefined);
          throw responseError(response.status, body);
        }
        const reader = response.body?.getReader();
        const chunks: BlobPart[] = [];
        let remaining = size;
        if (reader) {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              remaining -= value.byteLength;
              if (remaining < 0) throw new RoomFilesError(0);
              chunks.push(new Uint8Array(value));
            }
          } finally {
            void reader.cancel().catch(() => undefined);
          }
        }
        if (remaining !== 0) throw new RoomFilesError(0);
        return new Blob(chunks, { type: DOWNLOAD_TYPE });
      });
    } finally {
      deadline.stop();
    }
  };

  return {
    origin,
    status: (signal: AbortSignal) => request<RoomFilesStatus>('/status', signal),
    entries: (parent: string | null, cursor: string | null, signal: AbortSignal) =>
      request<PaginatedEntries>(withQuery('', { parent_id: parent, cursor }), signal),
    getEntry: (id: string, signal: AbortSignal) => request<EntryInfo>(entry(id), signal),
    resolve: (path: string, signal: AbortSignal) =>
      request<EntryInfo>(withQuery('/resolve', { path }), signal),
    createFolder: (name: string, parent: string | null, signal: AbortSignal) =>
      json<EntryInfo>('/folders', 'POST', { name, parent_id: parent ?? undefined }, signal),
    changeEntry: (
      id: string,
      etag: string,
      { name, parent_id }: Destination,
      signal: AbortSignal
    ) => json<EntryInfo>(entry(id), 'PATCH', { expected_etag: etag, name, parent_id }, signal),
    trashEntry: (id: string, etag: string, signal: AbortSignal) =>
      request<TrashedEntryInfo>(withQuery(entry(id), { expected_etag: etag }), signal, {
        method: 'DELETE',
      }),
    upload: (file: File, name: string, parent: string | null, signal: AbortSignal) =>
      upload(
        'POST',
        withQuery('/upload', { name, parent_id: parent, mime_type: uploadMime(file) }),
        file,
        signal
      ),
    uploadVersion: (id: string, etag: string, file: File, signal: AbortSignal) =>
      upload(
        'PUT',
        withQuery(`${entry(id)}/upload`, { expected_etag: etag, mime_type: uploadMime(file) }),
        file,
        signal
      ),
    content: (id: string, versionNumber: number, signal: AbortSignal) =>
      request<EntryContentResponse>(
        withQuery(`${entry(id)}/content`, { version_number: versionNumber }),
        signal
      ),
    versions: (id: string, cursor: string | null, signal: AbortSignal) =>
      request<PaginatedVersions>(withQuery(`${entry(id)}/versions`, { cursor }), signal),
    restoreVersion: (id: string, number: number, etag: string, signal: AbortSignal) =>
      json<EntryInfo>(`${version(id, number)}/restore`, 'POST', { expected_etag: etag }, signal),
    trash: (cursor: string | null, signal: AbortSignal) =>
      request<PaginatedTrash>(withQuery('/trash', { cursor }), signal),
    restoreTrash: (
      id: string,
      etag: string,
      { name, parent_id, on_conflict }: RestoreOptions,
      signal: AbortSignal
    ) =>
      json<EntryInfo>(
        `${trash(id)}/restore`,
        'POST',
        { expected_etag: etag, name, parent_id, on_conflict },
        signal
      ),
    purge: (id: string, etag: string, signal: AbortSignal) =>
      request<void>(withQuery(trash(id), { expected_etag: etag }), signal, { method: 'DELETE' }),
    mintRawTicket,
    rawUrl,
    fetchBytes,
  };
}

export type RoomFilesApi = ReturnType<typeof roomFilesApi>;
