export type RoomFilesQuota = {
  used_bytes: number;
  max_room_bytes: number;
  max_file_bytes: number;
  max_inline_bytes: number;
  entry_count: number;
  max_entries: number;
};

export type RoomFilesStatus = {
  enabled: boolean;
  reason: 'encrypted_room' | null;
  can_write: boolean;
  can_moderate: boolean;
  quota: RoomFilesQuota | null;
  trash_retention_days: number;
};

export type VersionInfo = {
  version_number: number;
  sha256: string;
  size_bytes: number;
  mime_type: string;
  actor_id: string;
  created_at: string;
  restored_from_version: number | null;
};

export type EntryInfo = {
  entry_id: string;
  parent_id: string | null;
  kind: 'file' | 'folder';
  name: string;
  path: string;
  etag: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  updated_by: string;
  current_version: VersionInfo | null;
};

export type TrashedEntryInfo = Omit<EntryInfo, 'parent_id' | 'path' | 'updated_by'> & {
  original_path: string;
  original_parent_id: string | null;
  trashed_at: string;
  trashed_by: string;
  expires_at: string;
  item_count: number;
  total_bytes: number;
  can_purge: boolean;
};

export type EntryContentResponse = {
  entry: EntryInfo;
  version: VersionInfo;
  content: string;
  encoding: 'utf-8' | 'base64';
};

export type RawTicketResponse = { ticket: string; expires_at: number };
export type PaginatedEntries = { entries: EntryInfo[]; next_cursor: string | null };
export type PaginatedVersions = { versions: VersionInfo[]; next_cursor: string | null };
export type PaginatedTrash = { entries: TrashedEntryInfo[]; next_cursor: string | null };

export type RoomFilesErrorCode =
  | 'encrypted_room'
  | 'encryption_state_unavailable'
  | 'room_access_unavailable'
  | 'not_joined'
  | 'write_forbidden'
  | 'purge_forbidden'
  | 'entry_not_found'
  | 'version_not_found'
  | 'stale_etag'
  | 'name_conflict'
  | 'not_a_file'
  | 'invalid_move'
  | 'restore_parent_missing'
  | 'invalid_path'
  | 'invalid_name'
  | 'invalid_encoding'
  | 'invalid_mime_type'
  | 'inline_content_too_large'
  | 'file_too_large'
  | 'entry_limit_exceeded'
  | 'version_limit_exceeded'
  | 'room_quota_exceeded';

export class RoomFilesError extends Error {
  constructor(
    readonly status: number,
    readonly code?: RoomFilesErrorCode | (string & {}),
    readonly detail?: unknown,
    readonly extra: Record<string, unknown> = {},
    readonly outcomeUnknown = false
  ) {
    super(typeof detail === 'string' ? detail : `Room files request failed (${status}).`);
    this.name = 'RoomFilesError';
  }
}
