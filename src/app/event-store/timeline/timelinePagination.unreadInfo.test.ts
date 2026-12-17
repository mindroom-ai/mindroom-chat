import { describe, expect, it } from 'vitest';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { trustAgentsOfViewer } from '../../matrix/protocol/untrustedContent';
import { getRoomUnreadInfo } from './timelinePagination';

/**
 * A room whose live timeline holds `loaded`, with the reader's receipt on `receiptEventId`; the
 * reader sent the events of `own`, someone else the rest.
 */
const makeRoom = (
  loaded: string[],
  receiptEventId: string | undefined,
  own: string[] = [],
  ...trailing: MatrixEvent[]
) => {
  const timeline = {
    getEvents: () => [
      ...loaded.map((id) => ({
        getId: () => id,
        getSender: () => (own.includes(id) ? '@reader:x' : '@writer:x'),
      })),
      ...trailing,
    ],
    getNeighbouringTimeline: () => null,
  };
  return {
    myUserId: '@reader:x',
    // As the SDK does: a receipt on an event it has not loaded reads as none.
    getEventReadUpTo: () =>
      receiptEventId && loaded.includes(receiptEventId) ? receiptEventId : null,
    getReadReceiptForUserId: () => (receiptEventId ? { eventId: receiptEventId } : null),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
    getLiveTimeline: () => timeline,
  } as unknown as Room;
};

describe('getRoomUnreadInfo', () => {
  it('points at a loaded read marker', () => {
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', '$3'], '$2'), true)).toEqual({
      readUptoEventId: '$2',
      inLiveTimeline: true,
      scrollTo: true,
    });
  });

  it('keeps a read marker on an event further back than the loaded rows', () => {
    expect(getRoomUnreadInfo(makeRoom(['$281', '$300'], '$100'))).toEqual({
      readUptoEventId: '$100',
      inLiveTimeline: false,
      scrollTo: false,
    });
  });

  it('has nothing to show when only the reader’s own events follow the marker', () => {
    // Messages the reader sent, or unsent ones a reload put back as local echoes.
    const own = ['~3', '~4'];
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', ...own], '$2', own))).toBeUndefined();
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', '$3', '~4'], '$2', ['~4']))).toEqual({
      readUptoEventId: '$2',
      inLiveTimeline: true,
      scrollTo: false,
    });
  });

  it('has nothing to show when the reader read the newest event or has no receipt', () => {
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2'], '$2'))).toBeUndefined();
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2'], undefined))).toBeUndefined();
  });

  it.each(['io.mindroom.thread.link', 'm.room.encrypted'])(
    'does not show a New messages divider for a trailing %s reference',
    (type) => {
      const marker = new MatrixEvent({
        event_id: '$link',
        sender: '@writer:x',
        type,
        content: {
          'io.mindroom.suppress_push': true,
          'm.relates_to': { rel_type: 'm.reference', event_id: '$read' },
        },
      });
      expect(getRoomUnreadInfo(makeRoom(['$read'], '$read', [], marker), true)).toBeUndefined();
    }
  );

  it('offers a jump only when there is public news after the receipt', () => {
    trustAgentsOfViewer('@reader:x');
    const draft = new MatrixEvent({
      event_id: '$draft',
      sender: '@mindroom_notifier:x',
      type: 'm.room.message',
      content: {
        msgtype: 'm.notice',
        'io.mindroom.stream_status': 'streaming',
        'io.mindroom.quiet_progress': true,
        'io.mindroom.suppress_push': true,
      },
    });
    const edit = (content: Record<string, unknown>) =>
      new MatrixEvent({
        ...draft.event,
        event_id: '$checkpoint',
        content: { ...content, 'm.relates_to': { rel_type: 'm.replace', event_id: '$draft' } },
      });
    const quiet = draft.getOriginalContent();
    const checkpoint = edit({ ...quiet, 'm.new_content': quiet });
    const ordinaryEdit = edit({ ...quiet, 'm.new_content': { msgtype: 'm.text', body: 'Edited' } });
    const unread = (loaded: string[], ...trailing: MatrixEvent[]) =>
      getRoomUnreadInfo(makeRoom(loaded, '$read', [], ...trailing), true);
    const jump = { readUptoEventId: '$read', inLiveTimeline: true, scrollTo: true };
    expect(unread(['$read'], draft)).toBeUndefined();
    expect.soft(unread(['$read'], draft, checkpoint)).toBeUndefined();
    expect(unread(['$read', '$public'], draft, checkpoint)).toEqual(jump);
    expect(unread(['$read'], ordinaryEdit)).toEqual(jump);
  });

  it.each(['io.mindroom.scheduled.run', 'm.room.encrypted'])(
    'does not add a New messages marker for a trailing %s silent audit after my message',
    (type) => {
      trustAgentsOfViewer('@reader:x');
      const afterMyMessage = (content: Record<string, unknown>, eventType = type) =>
        makeRoom(
          ['$read', '$mine'],
          '$read',
          ['$mine'],
          new MatrixEvent({
            event_id: '$later',
            sender: '@mindroom_notifier:x',
            type: eventType,
            content,
          })
        );
      const flagged = afterMyMessage({ 'io.mindroom.silent_scheduled': true });
      expect(getRoomUnreadInfo(flagged, true)).toBeUndefined();
      const genericQuiet = afterMyMessage(
        { 'io.mindroom.suppress_push': true },
        'm.room.encrypted'
      );
      expect(getRoomUnreadInfo(genericQuiet, true)).toEqual({
        readUptoEventId: '$read',
        inLiveTimeline: true,
        scrollTo: true,
      });
    }
  );
});
