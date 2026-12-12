import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { attachmentSendRows } from './attachmentSendRows';

const makeSend = (threaded: boolean) => {
  const events = [0, 1].map(
    (index) =>
      new MatrixEvent({
        event_id: `$part${index}`,
        room_id: '!room:example.org',
        sender: '@sender:example.org',
        type: 'm.room.message',
        content: {
          msgtype: 'm.file',
          body: `file${index}`,
          url: 'mxc://example.org/file',
          'io.mindroom.submission': {
            id: 'send',
            more: index === 0,
            version: 2,
            index,
            total: 2,
            role: 'attachment',
          },
          ...(threaded &&
            index === 1 && {
              'm.relates_to': { rel_type: 'm.thread', event_id: '$part0' },
            }),
        },
      })
  );
  return [events[0]!, events[1]!] as const;
};

describe('attachmentSendRows', () => {
  it('hides only members already represented by a drawn anchor', () => {
    const [anchor, next] = makeSend(false);
    const reply = new MatrixEvent({ event_id: '$reply', type: 'm.room.message' });
    const plan = attachmentSendRows({ rows: [anchor, reply, next] });
    expect([...plan.byAnchor.keys()]).toEqual(['$part0']);
    expect([...plan.hiddenEventIds]).toEqual(['$part1']);
    expect(attachmentSendRows({ rows: [next, reply] }).hiddenEventIds.size).toBe(0);
  });

  it('uses already loaded thread children but not separate room peers outside the window', () => {
    const [anchor, next] = makeSend(true);
    const rows = [anchor];
    expect(attachmentSendRows({ rows }).byAnchor.size).toBe(0);
    expect(attachmentSendRows({ rows, loadedChildren: () => [next] }).byAnchor.size).toBe(1);
  });

  it('keeps a targeted member or one with its own controls standalone', () => {
    const [anchor, next] = makeSend(false);
    const rows = [anchor, next];
    expect(
      attachmentSendRows({ rows, keepsRow: (event) => event === next }).hiddenEventIds.size
    ).toBe(0);
    expect(
      attachmentSendRows({ rows, keepsRow: (event) => event === anchor }).hiddenEventIds.size
    ).toBe(1);
  });
});
