// @vitest-environment jsdom
import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { roomTimelineRowSizing, threadTimelineRowSizing } from './roomTimelineRows';

const message = (body: string, eventId = '$first') =>
  new MatrixEvent({
    event_id: eventId,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.message',
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: 'm.text', body },
  });

describe('timeline row sizing', () => {
  it.each([
    { readingLayout: false, headerPx: 60 },
    { readingLayout: true, headerPx: 68 },
  ])(
    'estimates a $headerPx px header in both lists with readingLayout=$readingLayout',
    ({ readingLayout, headerPx }) => {
      const rows = [message('hello')];
      const options = { compactLayout: false, coarsePointer: true, readingLayout };
      const room = roomTimelineRowSizing({ ...options, roomRowsRef: { current: rows } });
      const thread = threadTimelineRowSizing({ ...options, threadEvents: rows });
      const rowPx = 8 + 22 + headerPx;

      expect(room.estimateSize(0)).toBe(rowPx + 0.5); // Room's unmeasured row offset.
      expect(thread.estimateSize(0)).toBe(rowPx);
    }
  );

  it.each([false, true])(
    'prices the first dated row in a sliced room (compact=%s)',
    (compactLayout) => {
      const rows = [message('Notes', '$earlier'), message('Notes', '$shown')];
      const estimate = (hidden: boolean) =>
        roomTimelineRowSizing({
          compactLayout,
          chronologicalRoom: true,
          roomRowsRef: { current: rows },
          activeRangeRef: { current: { start: 1, end: 2 } },
          hiddenIds: hidden ? new Set(['$earlier']) : undefined,
        }).estimateSize(0);
      expect(estimate(true)).toBe(estimate(false) + 26);
    }
  );

  it('honors room Expand All on the same ordinary text row', () => {
    const rows = [message('line\n'.repeat(11) + 'last line')];
    const room = { compactLayout: false, coarsePointer: true, roomRowsRef: { current: rows } };
    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
    expect(roomTimelineRowSizing({ ...room, expandAll: true }).estimateSize(0)).toBe(68.5 + 264);
    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
  });

  it.each(['room', 'thread'])('honors the live manual fold override in the %s list', (list) => {
    const rows = [message('line\n'.repeat(11) + 'last line')];
    const manualExpansionState = new Map<string, boolean>();
    const options = { compactLayout: false, coarsePointer: true, manualExpansionState };
    const room = list === 'room';
    const { estimateSize } = room
      ? roomTimelineRowSizing({ ...options, roomRowsRef: { current: rows }, expandAll: true })
      : threadTimelineRowSizing({ ...options, threadEvents: rows });
    const chrome = room ? 68.5 : 68;

    expect(estimateSize(0)).toBe(chrome + (room ? 264 : 176));
    manualExpansionState.set('$first', !room);
    expect(estimateSize(0)).toBe(chrome + (room ? 176 : 264));
    manualExpansionState.delete('$first');
    expect(estimateSize(0)).toBe(chrome + (room ? 264 : 176));
  });

  it('bypasses the fold only while the caption has inline pastes in either list', () => {
    const caption = message('line\n'.repeat(11) + 'last line');
    const rows = [caption];
    const options = { compactLayout: false, coarsePointer: true };
    const attachment = {
      id: 'paste-123456',
      fileName: 'paste.txt',
      mxcUri: 'mxc://example.org/p',
      mimeType: 'text/plain',
    };
    const paste = { event: new MatrixEvent({ event_id: '$paste' }), attachment };
    const inlinePastesByCaption = new Map([['$first', new Map([[attachment.id, paste]])]]);
    const room = { ...options, roomRowsRef: { current: rows } };
    const thread = { ...options, threadEvents: rows };

    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
    expect(roomTimelineRowSizing({ ...room, inlinePastesByCaption }).estimateSize(0)).toBe(
      68.5 + 264 + 155
    );
    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
    expect(threadTimelineRowSizing(thread).estimateSize(0)).toBe(68 + 176);
    expect(threadTimelineRowSizing({ ...thread, inlinePastesByCaption }).estimateSize(0)).toBe(
      68 + 264 + 155
    );
    expect(threadTimelineRowSizing(thread).estimateSize(0)).toBe(68 + 176);

    const zoom = { foldedBodyPx: 220 };
    expect(roomTimelineRowSizing({ ...room, ...zoom }).estimateSize(0)).toBe(68.5 + 220);
    expect(threadTimelineRowSizing({ ...thread, ...zoom }).estimateSize(0)).toBe(68 + 220);
  });
});
