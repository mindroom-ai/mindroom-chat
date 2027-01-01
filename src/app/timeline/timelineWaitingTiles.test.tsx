// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { MatrixEvent, type EventTimelineSet } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { renderTimelineTiles } from './roomTimelineRows';
import type { TimelineMessageData } from './message-rendering/types';
import { NO_VOICE_TRANSCRIPTS } from '../messages/voiceTranscripts';
import { NO_MODEL_CHANGES } from '../messages/modelChanges';

const SENT_AT = new Date(2026, 10, 3, 12, 0).getTime();

const event = (id: string, type: string, content: Record<string, unknown>): MatrixEvent =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    sender: '@sam:example.org',
    type,
    origin_server_ts: SENT_AT,
    content,
  });
const encrypted = (id: string, content: Record<string, unknown> = {}): MatrixEvent =>
  event(id, 'm.room.encrypted', { ciphertext: 'placeholder', ...content });

type Crypto = Parameters<MatrixEvent['attemptDecryption']>[0];
const decrypt = (target: MatrixEvent, body: string | undefined) =>
  target.attemptDecryption({
    decryptEvent: async () => {
      if (body === undefined) throw new Error('missing key');
      return { clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body } } };
    },
  } as unknown as Crypto);

const messageData = {
  approvalTimeline: { hiddenEventIds: new Set<string>() },
  threadSummaryTimeline: { hiddenEventIds: new Set<string>() },
  secretRequestTimeline: { hiddenEventIds: new Set<string>() },
  voiceTranscripts: NO_VOICE_TRANSCRIPTS,
  modelChanges: NO_MODEL_CHANGES,
} as unknown as TimelineMessageData;

/** The height each row's tile keeps, in px; '' for a row that is as tall as what it draws. */
const keptHeights = (surface: 'room' | 'thread', rows: MatrixEvent[]): string[] => {
  const tiles = renderTimelineTiles({
    virtualItems: rows.map((row, index) => ({
      index,
      key: row.getId()!,
      start: index * 40,
      size: 40,
      end: (index + 1) * 40,
      lane: 0,
    })),
    ...(surface === 'thread'
      ? { threadId: rows[0]!.getId()!, threadEvents: rows }
      : {
          roomWindowRows: rows,
          roomRowEntries: rows.map((row, absoluteIndex) => ({ event: row, absoluteIndex })),
        }),
    ignoredUsersSet: new Set(),
    showHiddenEvents: false,
    timelineSet: {} as EventTimelineSet,
    focusItem: undefined,
    messageData,
    renderEvent: () => null,
    isQuietMarkerRow: () => false,
    measureElement: () => undefined,
  });
  const { container } = render(<>{tiles}</>);
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-index]'),
    (tile) => tile.style.minHeight
  );
};

describe.each(['room', 'thread'] as const)('the tiles of an encrypted %s', (surface) => {
  afterEach(cleanup);

  it('keep the height of a message until its first decryption', async () => {
    const waiting = encrypted('$waiting');
    const unreadable = encrypted('$unreadable');
    const edit = encrypted('$edit', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$waiting' },
    });
    const rows = [
      event('$clear', 'm.room.message', { msgtype: 'm.text', body: 'Sample' }),
      waiting,
      unreadable,
      edit,
    ];
    await decrypt(unreadable, undefined);
    expect(keptHeights(surface, rows)).toEqual(['', '40px', '', '']);

    cleanup();
    await decrypt(waiting, 'Sample answer');
    expect(keptHeights(surface, rows)).toEqual(['', '', '', '']);
  });
});
