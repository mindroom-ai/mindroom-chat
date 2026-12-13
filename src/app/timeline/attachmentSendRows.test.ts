import {
  createClient,
  Direction,
  EventTimeline,
  MatrixEvent,
  Room,
  type EventTimelineSet,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { isQuietAttachmentAnchor } from '../event-store/timeline/attachmentSendRowOwners';
import {
  attachmentSendRows,
  expandAttachmentSendRows,
  hiddenBeforeAttachmentSendFolding,
  loadedRoomAttachmentSiblings,
  memberTimelineSet,
  ownsAttachmentSendRow,
} from './attachmentSendRows';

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

describe('expandAttachmentSendRows', () => {
  it('lists each Classic send member once in Threads, before the next row', () => {
    const [anchor, member] = makeSend(false);
    const next = new MatrixEvent({ event_id: '$next', type: 'm.room.message' });
    const rows = [anchor, member, next];
    const sends = attachmentSendRows({ rows });
    expect(expandAttachmentSendRows(rows, sends)).toEqual([anchor, member, next]);
  });
});

describe('hiddenBeforeAttachmentSendFolding', () => {
  it('hides grouped members, keeps anchors, and defers other rows to paste visibility', () => {
    const [anchor, member] = makeSend(false);
    const paste = new MatrixEvent({ event_id: '$paste', type: 'm.room.message' });
    const idless = new MatrixEvent({ type: 'm.room.message' });
    const isHiddenWithPastes = vi.fn((event: MatrixEvent) => event === paste || event === anchor);
    const isHidden = hiddenBeforeAttachmentSendFolding(
      attachmentSendRows({ rows: [anchor, member, paste, idless] }),
      isHiddenWithPastes
    );

    expect(isHidden(anchor)).toBe(false);
    expect(isHidden(member)).toBe(true);
    expect(isHidden(paste)).toBe(true);
    expect(isHidden(idless)).toBe(false);
    expect(isHiddenWithPastes.mock.calls).toEqual([[paste], [idless]]);
  });
});

it('scans loaded room segments once and reads each Classic thread once, only after finding an enabled key', () => {
  const [file] = makeSend(false);
  const key = 'org.example.source_id';
  const anchor = new MatrixEvent({
    ...file.event,
    event_id: '$text',
    origin_server_ts: 7,
    content: { msgtype: 'm.text', body: 'Text', [key]: 'joint' },
  });
  const sibling = new MatrixEvent({
    ...anchor.event,
    event_id: '$file',
    content: { msgtype: 'm.file', body: 'File', url: 'mxc://example.org/file', [key]: 'joint' },
  });
  const reply = new MatrixEvent({
    ...anchor.event,
    event_id: '$reply',
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$text' } },
  });
  const readSegment = vi.fn(() => [sibling, reply, file]);
  const roomSegment = { getEvents: readSegment, getNeighbouringTimeline: () => null };
  const readTimeline = vi.fn(() => [roomSegment]);
  const live = { getNeighbouringTimeline: () => null };
  const getThread = vi.fn(() => ({
    events: [reply],
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => live }),
  }));
  const room = {
    getUnfilteredTimelineSet: () => ({
      getTimelines: readTimeline,
      getLiveTimeline: () => roomSegment,
    }),
    getThread,
  } as unknown as Room;
  expect(loadedRoomAttachmentSiblings(room, [anchor], [])).toBeUndefined();
  expect(loadedRoomAttachmentSiblings(room, [file], [key])).toBeUndefined();
  expect(readTimeline).not.toHaveBeenCalled();
  expect(loadedRoomAttachmentSiblings(room, [anchor, reply, reply], [key], true)).toEqual([
    sibling,
    reply,
  ]);
  expect(readTimeline).toHaveBeenCalledTimes(1);
  expect(readSegment).toHaveBeenCalledTimes(1);
  expect(getThread.mock.calls).toEqual([['$text']]);

  const visible = (rows: MatrixEvent[], keepsRow?: (event: MatrixEvent) => boolean) =>
    attachmentSendRows({
      rows,
      extraEvents: [anchor, sibling],
      keepsRow,
      relatedContentKeys: [key],
    });
  expect(visible([sibling]).hiddenEventIds.size).toBe(0);
  expect(visible([anchor], (event) => event === sibling).byAnchor.size).toBe(0);
  expect(expandAttachmentSendRows([anchor], visible([anchor]))).toEqual([anchor, sibling]);
});

it('resolves reactions for a room-level sibling borrowed into an open thread', () => {
  const room = new Room(
    '!room:example.org',
    createClient({ baseUrl: 'https://example.org' }),
    '@author:example.org'
  );
  const [, file] = makeSend(false);
  const threadSet = {} as EventTimelineSet;
  const ownsRow = () => ownsAttachmentSendRow(room, file, threadSet, new Set());
  expect(ownsRow()).toBe(false);
  expect(memberTimelineSet(room, file, threadSet)).toBe(room.getUnfilteredTimelineSet());
  room.relations.aggregateChildEvent(
    new MatrixEvent({
      type: 'm.reaction',
      event_id: '$reaction',
      sender: '@author:example.org',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: file.getId(), key: '👍' } },
    })
  );
  expect(ownsRow()).toBe(true);
});

it.each(['bundled', 'fallback'])(
  'keeps an external file with %s replies and no SDK thread',
  (source) => {
    const room = new Room(
      '!room:example.org',
      createClient({ baseUrl: 'https://example.org' }),
      '@viewer:example.org'
    );
    const key = 'org.example.source_id';
    const text = new MatrixEvent({
      event_id: '$text',
      room_id: room.roomId,
      sender: '@sender:example.org',
      type: 'm.room.message',
      origin_server_ts: 7,
      content: { msgtype: 'm.text', body: 'Text', [key]: 'joint' },
    });
    const file = new MatrixEvent({
      ...text.event,
      event_id: '$file',
      content: { msgtype: 'm.file', body: 'File', url: 'mxc://example.org/file', [key]: 'joint' },
      unsigned: source === 'bundled' ? { 'm.relations': { 'm.thread': { count: 2 } } } : undefined,
    });
    const rows = [text, file];
    const options = { rows, relatedContentKeys: [key] };
    expect(room.getThread('$file')).toBeNull();
    expect(attachmentSendRows(options).hiddenEventIds.has('$file')).toBe(true);
    const sends = attachmentSendRows({
      ...options,
      keepsRow: (event, group) =>
        ownsAttachmentSendRow(room, event, room.getUnfilteredTimelineSet(), new Set(), {
          textAnchored: group.anchor === group.caption,
          fallbackReplyCount: source === 'fallback' ? 2 : undefined,
        }),
    });
    expect(expandAttachmentSendRows(rows, sends)).toEqual(rows);
    expect(sends.hiddenEventIds.size).toBe(0);
  }
);

it('leaves the media reply visible when its text would render as a quiet trigger marker', () => {
  const viewerId = '@viewer:example.org';
  const room = new Room(
    '!room:example.org',
    createClient({ baseUrl: 'https://example.org' }),
    viewerId
  );
  const key = 'org.example.source_id';
  const reply = (id: string, content: Record<string, unknown>) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: '@mindroom_helper:example.org',
      type: 'm.room.message',
      origin_server_ts: 7,
      content: {
        ...content,
        [key]: 'pair',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
  const text = reply('$wake', {
    msgtype: 'm.text',
    body: 'Check the report',
    'com.mindroom.source_kind': 'external_trigger',
  });
  const file = reply('$file', {
    msgtype: 'm.file',
    body: 'Report',
    url: 'mxc://example.org/report',
  });
  const plan = (viewer: string | undefined) =>
    attachmentSendRows({
      rows: [text, file],
      relatedContentKeys: [key],
      keepsTextAnchorRow: (event) =>
        isQuietAttachmentAnchor(room, event, event.getContent(), viewer),
    });
  expect(plan(undefined).hiddenEventIds.has('$file')).toBe(true);
  expect(plan(viewerId).hiddenEventIds.has('$file')).toBe(false);
});

it('keeps attachment and gallery order when an earlier loaded file moves into the window', () => {
  const key = 'org.example.source_id';
  const event = (id: string, content: Record<string, unknown>) =>
    new MatrixEvent({
      event_id: id,
      room_id: '!room:example.org',
      sender: '@sender:example.org',
      origin_server_ts: 7,
      type: 'm.room.message',
      content: { ...content, [key]: 'joint' },
    });
  const file = { msgtype: 'm.image', body: 'Photo', url: 'mxc://example.org/photo' };
  const first = event('$first', file);
  const anchor = event('$text', { msgtype: 'm.text', body: 'Text' });
  const last = event('$last', file);
  const loaded = [first, anchor, last];
  const room = new Room(
    '!room:example.org',
    createClient({ baseUrl: 'https://example.org' }),
    '@viewer:example.org'
  );
  const set = room.getUnfilteredTimelineSet();
  const live = set.getLiveTimeline();
  const older = new EventTimeline(set);
  live.getEvents().push(anchor, last);
  older.getEvents().push(first);
  live.setNeighbouringTimeline(older, Direction.Backward);
  older.setNeighbouringTimeline(live, Direction.Forward);
  vi.spyOn(set, 'getTimelines').mockReturnValue([live, older]);
  const relatedContentKeys = [key];
  const threadRows = [anchor];
  const threadSend = attachmentSendRows({
    rows: threadRows,
    relatedContentKeys,
    extraEvents: loadedRoomAttachmentSiblings(room, threadRows, relatedContentKeys),
  });
  expect(expandAttachmentSendRows(threadRows, threadSend)).toEqual([anchor, first, last]);
  for (const rows of [loaded.slice(1), loaded]) {
    const extraEvents = loadedRoomAttachmentSiblings(room, rows, relatedContentKeys, false, loaded);
    const sends = attachmentSendRows({ rows, extraEvents, relatedContentKeys });
    expect(sends.byAnchor.get('$text')?.members).toEqual([anchor, first, last]);
    expect(expandAttachmentSendRows(loaded, sends)).toEqual([anchor, first, last]);
  }
});
