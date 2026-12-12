// @vitest-environment jsdom
import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { roomTimelineRowSizing, threadTimelineRowSizing } from './roomTimelineRows';

describe('timeline row sizing', () => {
  it.each([
    { readingLayout: false, headerPx: 60 },
    { readingLayout: true, headerPx: 68 },
  ])(
    'estimates a $headerPx px header in both lists with readingLayout=$readingLayout',
    ({ readingLayout, headerPx }) => {
      const rows = [
        new MatrixEvent({
          event_id: '$first',
          room_id: '!room:example.org',
          sender: '@alice:example.org',
          type: 'm.room.message',
          origin_server_ts: 1_700_000_000_000,
          content: { msgtype: 'm.text', body: 'hello' },
        }),
      ];
      const options = { compactLayout: false, coarsePointer: true, readingLayout };
      const room = roomTimelineRowSizing({ ...options, roomRowsRef: { current: rows } });
      const thread = threadTimelineRowSizing({ ...options, threadEvents: rows });
      const rowPx = 8 + 22 + headerPx;

      expect(room.estimateSize(0)).toBe(rowPx + 0.5); // Room's unmeasured row offset.
      expect(thread.estimateSize(0)).toBe(rowPx);
    }
  );
});
