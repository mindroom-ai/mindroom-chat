import { isRecord } from '../../lib/isRecord';

export const SAVED_MESSAGES_EVENT = 'io.mindroom.saved_messages';
export const MAX_SAVED_ITEMS = 250;
export const MAX_SAVED_BYTES = 48 * 1024;

export type SavedMessage = {
  room_id: string;
  event_id: string;
  thread_root_id?: string;
  saved_at: number;
};

type SavedPayload = { version: 1; items: SavedMessage[] };
export type SavedMessages = { items: readonly SavedMessage[]; unsupportedVersion: boolean };

export class SavedMessagesError extends Error {
  constructor(readonly code: 'capacity' | 'unsupportedVersion' | 'invalid') {
    super(code);
  }
}

function readItem(value: unknown): SavedMessage | undefined {
  if (!isRecord(value)) return undefined;
  const { room_id, event_id, thread_root_id, saved_at } = value;
  if (
    typeof room_id !== 'string' ||
    !room_id.startsWith('!') ||
    typeof event_id !== 'string' ||
    !event_id.startsWith('$') ||
    (thread_root_id !== undefined &&
      (typeof thread_root_id !== 'string' || !thread_root_id.startsWith('$'))) ||
    typeof saved_at !== 'number' ||
    !Number.isFinite(saved_at) ||
    saved_at < 0
  )
    return undefined;
  return { room_id, event_id, ...(thread_root_id !== undefined && { thread_root_id }), saved_at };
}

const newestFirst = (a: SavedMessage, b: SavedMessage) => b.saved_at - a.saved_at;

function readItems(values: readonly unknown[]): SavedMessage[] {
  const unique = new Map<string, SavedMessage>();
  for (const value of values) {
    const item = readItem(value);
    if (item && (unique.get(item.event_id)?.saved_at ?? -1) < item.saved_at) {
      unique.set(item.event_id, item);
    }
  }
  return [...unique.values()].sort(newestFirst);
}

// Missing or non-numeric versions are treated as empty, and writes drop unknown top-level v1 fields.
export function parseSavedMessages(payload: unknown): SavedMessages {
  const version = isRecord(payload) ? payload.version : undefined;
  const unsupportedVersion = typeof version === 'number' && version > 1;
  const items =
    (version === 1 || unsupportedVersion) && isRecord(payload) && Array.isArray(payload.items)
      ? readItems(payload.items)
      : [];
  return { items, unsupportedVersion };
}

export type SavedDelta = { add: SavedMessage } | { remove: string };

export function applySavedDelta(
  items: readonly SavedMessage[],
  delta: SavedDelta
): readonly SavedMessage[] {
  if ('remove' in delta) return items.filter((item) => item.event_id !== delta.remove);
  if (items.some((item) => item.event_id === delta.add.event_id)) return items;
  return [...items, delta.add].sort(newestFirst);
}

export function serializeSavedMutation(state: SavedMessages, delta: SavedDelta): SavedPayload {
  if (state.unsupportedVersion) throw new SavedMessagesError('unsupportedVersion');
  const payload: SavedPayload = {
    version: 1,
    items: readItems(applySavedDelta(state.items, delta)),
  };
  if (
    'add' in delta &&
    (payload.items.length > MAX_SAVED_ITEMS ||
      new TextEncoder().encode(JSON.stringify(payload)).length > MAX_SAVED_BYTES)
  )
    throw new SavedMessagesError('capacity');
  return payload;
}

export function createSavedDelta(
  reference: Omit<SavedMessage, 'saved_at'>,
  saved: boolean
): SavedDelta {
  const item = readItem({ ...reference, saved_at: Date.now() });
  if (!item) throw new SavedMessagesError('invalid');
  return saved ? { remove: item.event_id } : { add: item };
}
