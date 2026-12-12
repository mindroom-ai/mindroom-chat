import { vi } from 'vitest';
import { roomFilesApi } from './api';
import type { EntryInfo, RoomFilesStatus, TrashedEntryInfo, VersionInfo } from './types';

export const ACTOR = '@reader:example.test';
export const ROOM_ID = '!files:example.test';
export const ORIGIN = 'https://files.example.test';
const TIMESTAMP = '2026-01-01T12:00:00Z';

export const version: VersionInfo = {
  version_number: 1,
  actor_id: ACTOR,
  created_at: TIMESTAMP,
  size_bytes: 5,
  mime_type: 'text/plain',
  sha256: 'fixture-hash',
  restored_from_version: null,
};
export const entry: EntryInfo = {
  entry_id: 'file-one',
  parent_id: null,
  kind: 'file',
  name: 'notes.txt',
  path: 'notes.txt',
  etag: 'etag-one',
  created_by: ACTOR,
  updated_by: ACTOR,
  created_at: TIMESTAMP,
  updated_at: TIMESTAMP,
  current_version: version,
};
export const trashed: TrashedEntryInfo = {
  entry_id: 'trash-one',
  kind: 'folder',
  name: 'Archive',
  original_path: 'Parent/Archive',
  original_parent_id: 'parent',
  etag: 'trash-etag',
  created_by: ACTOR,
  created_at: TIMESTAMP,
  updated_at: TIMESTAMP,
  trashed_at: TIMESTAMP,
  trashed_by: ACTOR,
  expires_at: '2026-01-31T12:00:00Z',
  current_version: null,
  item_count: 2,
  total_bytes: 2500,
  can_purge: true,
};
export const quota = {
  used_bytes: 500,
  max_room_bytes: 2000,
  max_file_bytes: 1000,
  max_inline_bytes: 500,
  entry_count: 1,
  max_entries: 100,
};
export const status: RoomFilesStatus = {
  enabled: true,
  reason: null,
  can_write: true,
  can_moderate: false,
  quota,
  trash_retention_days: 30,
};

export function testApi() {
  const api = roomFilesApi({ directOrigin: ORIGIN, request: vi.fn() }, ROOM_ID);
  return {
    ...api,
    entries: vi.fn<typeof api.entries>().mockResolvedValue({ entries: [entry], next_cursor: null }),
    getEntry: vi.fn<typeof api.getEntry>().mockResolvedValue(entry),
    content: vi
      .fn<typeof api.content>()
      .mockResolvedValue({ entry, version, encoding: 'utf-8', content: 'hello' }),
    fetchBytes: vi.fn<typeof api.fetchBytes>().mockResolvedValue(new Blob(['hello'])),
    mintRawTicket: vi
      .fn<typeof api.mintRawTicket>()
      .mockResolvedValue({ ticket: 'fixture-ticket', expires_at: 0 }),
    versions: vi
      .fn<typeof api.versions>()
      .mockResolvedValue({ versions: [version], next_cursor: null }),
    restoreVersion: vi.fn<typeof api.restoreVersion>().mockResolvedValue(entry),
    trash: vi.fn<typeof api.trash>().mockResolvedValue({ entries: [trashed], next_cursor: null }),
    restoreTrash: vi.fn<typeof api.restoreTrash>().mockResolvedValue(entry),
    purge: vi.fn<typeof api.purge>().mockResolvedValue(undefined),
    upload: vi.fn<typeof api.upload>().mockResolvedValue(entry),
    resolve: vi.fn<typeof api.resolve>().mockResolvedValue(entry),
    uploadVersion: vi.fn<typeof api.uploadVersion>().mockResolvedValue(entry),
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export const rejectOnAbort = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), {
      once: true,
    });
  });
