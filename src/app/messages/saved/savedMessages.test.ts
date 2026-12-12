import { describe, expect, it } from 'vitest';
import {
  MAX_SAVED_BYTES,
  MAX_SAVED_ITEMS,
  parseSavedMessages,
  SavedMessagesError,
  serializeSavedMutation,
} from './savedMessages';

const first = { room_id: '!room:example.org', event_id: '$first', saved_at: 12 };
const second = {
  room_id: '!other:example.org',
  event_id: '$second',
  thread_root_id: '$root',
  saved_at: 16,
};

describe('saved message account data', () => {
  it('keeps only valid reference fields in descending order, deduped by event id', () => {
    const state = parseSavedMessages({
      version: 1,
      items: [
        { room_id: '#alias', event_id: '$bad', saved_at: 12 },
        { ...first, event_id: '~pending' },
        { ...first, thread_root_id: null },
        { ...first, saved_at: -1 },
        { ...first, saved_at: Infinity },
        { ...first, saved_at: 3 },
        {
          ...second,
          body: 'private',
          sender: 'Alice',
          url: 'mxc://example.org/media',
          file: { key: 'key' },
        },
        first,
        { ...second, room_id: '!duplicate' },
      ],
    });
    expect(state.items).toEqual([second, first]);
    const withPrivateField = { ...first, event_id: '$new', body: 'plaintext' };
    expect(serializeSavedMutation(state, { add: withPrivateField })).toEqual({
      version: 1,
      items: [second, first, { ...first, event_id: '$new' }],
    });
  });

  it('reads recognizable references from a newer version but refuses every write', () => {
    const state = parseSavedMessages({ version: 2, items: [first], privateNewField: true });
    expect(state).toEqual({ items: [first], unsupportedVersion: true });
    expect(() => serializeSavedMutation(state, { remove: '$first' })).toThrow(
      new SavedMessagesError('unsupportedVersion')
    );
    expect(() => serializeSavedMutation(state, { add: second })).toThrow(
      new SavedMessagesError('unsupportedVersion')
    );
  });

  it('enforces both the item cap and UTF-8 byte cap without blocking cleanup', () => {
    const packed = (length: number) =>
      parseSavedMessages({
        version: 1,
        items: Array.from({ length }, (_, i) => ({ ...first, event_id: `$${i}` })),
      });
    const full = packed(MAX_SAVED_ITEMS);
    expect(serializeSavedMutation(packed(MAX_SAVED_ITEMS - 1), { add: first }).items).toHaveLength(
      MAX_SAVED_ITEMS
    );
    expect(() => serializeSavedMutation(full, { add: first })).toThrow(
      new SavedMessagesError('capacity')
    );
    expect(serializeSavedMutation(full, { remove: '$0' }).items).toHaveLength(MAX_SAVED_ITEMS - 1);

    const empty = packed(0);
    const withBytes = (bytes: number) => ({
      ...first,
      event_id: `$${'世'.repeat(Math.floor(bytes / 3))}${'x'.repeat(bytes % 3)}`,
    });
    const overhead = JSON.stringify({ version: 1, items: [{ ...first, event_id: '$' }] }).length;
    const exactly = serializeSavedMutation(empty, { add: withBytes(MAX_SAVED_BYTES - overhead) });
    expect(new TextEncoder().encode(JSON.stringify(exactly))).toHaveLength(MAX_SAVED_BYTES);
    expect(() =>
      serializeSavedMutation(empty, { add: withBytes(MAX_SAVED_BYTES - overhead + 1) })
    ).toThrow(new SavedMessagesError('capacity'));
  });
});
