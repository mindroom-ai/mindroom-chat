import { createClient, Direction, EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { restoreCachedRoomThreads } from '../event-store/sdk/roomTimelineSdk';
import { buildThreadRecord } from '../event-store/threads/threadRecord';
import { projectAttachmentSends } from '../event-store/timeline/attachmentSendPresentation';
import { getEditedEvent } from '../matrix/room';
import {
  attachmentSendRows,
  EMPTY_ATTACHMENT_SEND_ROWS,
  expandAttachmentSendRows,
  hiddenBeforeAttachmentSendFolding,
  loadedRoomAttachmentSiblings,
} from './attachmentSendRows';

const ROOM = '!room:example.org';
const VIEWER = '@viewer:example.org';
const KEY = 'org.example.source_id';
const relatedAttachments = { keys: [KEY] };
const makeRoom = (viewerId = VIEWER) =>
  new Room(ROOM, createClient({ baseUrl: 'https://example.org' }), viewerId);
const RELATED_MESSAGE = {
  room_id: ROOM,
  sender: '@sender:example.org',
  type: 'm.room.message',
  origin_server_ts: 7,
};
const related = (id: string, content: Record<string, unknown>) =>
  new MatrixEvent({ ...RELATED_MESSAGE, event_id: id, content: { [KEY]: 'joint', ...content } });
const file = { msgtype: 'm.image', body: 'Photo', url: 'mxc://example.org/photo' };
const text = { msgtype: 'm.text', body: 'Text' };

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
    const room = makeRoom();
    const plan = attachmentSendRows({ room, rows: [anchor, reply, next] });
    expect([...plan.byAnchor.keys()]).toEqual(['$part0']);
    expect([...plan.hiddenEventIds]).toEqual(['$part1']);
    expect([...plan.anchorByTail]).toEqual([['$part1', '$part0']]);
    const withoutAnchor = attachmentSendRows({ room, rows: [next, reply] });
    expect(withoutAnchor.hiddenEventIds.size).toBe(0);
    expect(withoutAnchor.anchorByTail.size).toBe(0);
  });

  it('keeps a native room file standalone once it has its own thread replies', () => {
    const [anchor, file] = makeSend(false);
    const room = makeRoom();
    const plan = () => attachmentSendRows({ room, rows: [anchor, file] });
    expect([...plan().hiddenEventIds]).toEqual(['$part1']);

    const thread = { length: 2 } as ReturnType<Room['getThread']>;
    vi.spyOn(room, 'getThread').mockImplementation((id) => (id === '$part1' ? thread : null));

    expect(plan()).toEqual(EMPTY_ATTACHMENT_SEND_ROWS);
  });

  it('keeps native sends ungrouped when a member is hidden', () => {
    const rows = makeSend(false);
    const plan = attachmentSendRows({
      room: makeRoom(),
      rows,
      isHidden: (event) => event === rows[1],
    });
    expect(plan.byAnchor.size).toBe(0);
  });

  it('borrows loaded native thread children but keeps a revealed member standalone', () => {
    const room = makeRoom();
    const [anchor, next] = makeSend(true);
    const rows = [anchor];
    const thread = { events: [next] } as ReturnType<Room['getThread']>;
    vi.spyOn(room, 'getThread').mockImplementation((id) => (id === '$part0' ? thread : null));
    expect(attachmentSendRows({ room, rows }).byAnchor.size).toBe(0);
    const plan = (id: string) =>
      attachmentSendRows({
        room,
        rows,
        includeNativeChildren: true,
        keepIds: new Set([id]),
      });
    expect(plan('$part1').hiddenEventIds.size).toBe(0);
    expect(plan('$part1').anchorByTail.size).toBe(0);
    expect(plan('$part0').hiddenEventIds.size).toBe(1);
    expect(plan('$part0').anchorByTail.get('$part1')).toBe('$part0');
  });
});

describe('expandAttachmentSendRows', () => {
  it('expands a send in slot order on either room surface and in a thread', () => {
    const [anchor, member] = makeSend(false);
    const next = new MatrixEvent({ event_id: '$next', type: 'm.room.message' });
    const rows = [anchor, next, member];
    const sends = attachmentSendRows({ room: makeRoom(), rows });
    expect(expandAttachmentSendRows(rows, sends)).toEqual([anchor, member, next]);
    expect(expandAttachmentSendRows([anchor, next], sends)).toEqual([anchor, member, next]);
  });
});

describe('hiddenBeforeAttachmentSendFolding', () => {
  it('hides grouped members, keeps anchors, and defers other rows to paste visibility', () => {
    const [anchor, member] = makeSend(false);
    const paste = new MatrixEvent({ event_id: '$paste', type: 'm.room.message' });
    const idless = new MatrixEvent({ type: 'm.room.message' });
    const isHiddenWithPastes = vi.fn((event: MatrixEvent) => event === paste || event === anchor);
    const isHidden = hiddenBeforeAttachmentSendFolding(
      attachmentSendRows({ room: makeRoom(), rows: [anchor, member, paste, idless] }),
      isHiddenWithPastes
    );

    expect(isHidden(anchor)).toBe(false);
    expect(isHidden(member)).toBe(true);
    expect(isHidden(paste)).toBe(true);
    expect(isHidden(idless)).toBe(false);
    expect(isHiddenWithPastes.mock.calls).toEqual([[paste], [idless]]);
  });
});

it('scans loaded room segments and each participating Classic thread once, only after opt-in', () => {
  const [native] = makeSend(false);
  const anchor = related('$text', text);
  const sibling = related('$file', file);
  const reply = related('$reply', {
    ...text,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$text' },
  });
  const readSegment = vi.fn(() => [sibling, reply, native]);
  const roomSegment = { getEvents: readSegment, getNeighbouringTimeline: () => null };
  const readTimelines = vi.fn(() => [roomSegment]);
  const live = { getNeighbouringTimeline: () => null };
  const getThread = vi.fn(() => ({
    events: [reply],
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => live }),
  }));
  const room = {
    getUnfilteredTimelineSet: () => ({
      getTimelines: readTimelines,
      getLiveTimeline: () => roomSegment,
    }),
    getThread,
  } as unknown as Room;
  expect(loadedRoomAttachmentSiblings(room, [anchor], [])).toBeUndefined();
  expect(loadedRoomAttachmentSiblings(room, [native], [KEY])).toBeUndefined();
  expect(readTimelines).not.toHaveBeenCalled();
  expect(loadedRoomAttachmentSiblings(room, [anchor, reply, reply], [KEY])).toEqual([
    sibling,
    reply,
  ]);
  expect(readTimelines).toHaveBeenCalledOnce();
  expect(readSegment).toHaveBeenCalledOnce();
  expect(getThread.mock.calls).toEqual([['$text']]);
});

it.each(['reaction', 'fork'])('keeps borrowed siblings after a %s', (owner) => {
  const room = makeRoom();
  const anchor = related('$text', text);
  const peer = related('$file', file);
  const sibling = related('$sibling', file);
  const timelineSet = makeRoom().getUnfilteredTimelineSet();
  const forksByThread = new Map<string, Map<string, boolean>>();
  const plan = () =>
    attachmentSendRows({
      room,
      rows: [anchor],
      loadedPeers: [peer, sibling],
      timelineSet,
      relatedAttachments: { ...relatedAttachments, forksByThread },
    });
  expect(plan().byAnchor.get('$text')?.members).toEqual([anchor, peer, sibling]);
  if (owner === 'reaction') {
    room.relations.aggregateChildEvent(
      new MatrixEvent({
        type: 'm.reaction',
        event_id: '$reaction',
        sender: VIEWER,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$file', key: '👍' } },
      })
    );
  } else {
    forksByThread.set('$file', new Map([['$file', true]]));
  }
  const projected = plan();
  expect(projected.byAnchor.get('$text')?.members).toEqual([anchor, sibling]);
  expect([...projected.hiddenEventIds]).toEqual(['$sibling']);
  expect([...projected.anchorByTail]).toEqual([['$sibling', '$text']]);
});

it.each(['bundled', 'cached'])('keeps a file with %s replies and no SDK thread', (source) => {
  const room = makeRoom();
  const anchor = related('$text', text);
  const peer = related('$file', file);
  if (source === 'bundled') peer.event.unsigned = { 'm.relations': { 'm.thread': { count: 2 } } };
  const threadRecords =
    source === 'cached'
      ? new Map([
          [
            '$file',
            buildThreadRecord({
              room,
              threadRootId: '$file',
              threadRootEvent: peer,
              history: { messageCount: 2 },
            }),
          ],
        ])
      : undefined;
  expect(room.getThread('$file')).toBeNull();
  expect(
    projectAttachmentSends(room, [anchor, peer], { ...relatedAttachments, threadRecords })
      .originalTextByFile.size
  ).toBe(0);
});

it.each([
  { kind: 'related', folded: false },
  { kind: 'native', folded: true },
])('keeps $kind row semantics with a restored reply and zero SDK count', ({ kind, folded }) => {
  const room = makeRoom();
  vi.spyOn(room.client, 'supportsThreads').mockReturnValue(true);
  const [anchor, peer] =
    kind === 'native'
      ? makeSend(false)
      : ([related('$text', text), related('$file', file)] as const);
  const peerId = peer.getId()!;
  const latestReply = new MatrixEvent({
    ...RELATED_MESSAGE,
    event_id: '$reply',
    content: { ...text, 'm.relates_to': { rel_type: 'm.thread', event_id: peerId } },
  });
  const rows = [anchor, peer];
  const plan = () =>
    attachmentSendRows({
      room,
      rows,
      relatedAttachments: kind === 'related' ? relatedAttachments : undefined,
    });
  expect(plan().hiddenEventIds.has(peerId)).toBe(true);

  restoreCachedRoomThreads(room, [{ rootEvent: peer, latestReply }]);

  expect(room.getThread(peerId)?.length).toBe(0);
  const record = buildThreadRecord({ room, threadRootId: peerId, threadRootEvent: peer });
  expect(record.status.replyCount).toBe(1);
  expect(plan().hiddenEventIds.has(peerId)).toBe(folded);
});

it('leaves a file standalone when the trusted text renders as a quiet trigger marker', () => {
  const anchor = new MatrixEvent({
    ...RELATED_MESSAGE,
    event_id: '$wake',
    sender: '@mindroom_helper:example.org',
    content: { ...text, [KEY]: 'joint', 'com.mindroom.source_kind': 'external_trigger' },
  });
  const peer = new MatrixEvent({
    ...anchor.event,
    event_id: '$file',
    content: { ...file, [KEY]: 'joint' },
  });
  const plan = (room: Room) => projectAttachmentSends(room, [anchor, peer], relatedAttachments);
  expect(plan(makeRoom('')).originalTextByFile.get('$file')).toBe(anchor);
  expect(plan(makeRoom()).originalTextByFile.size).toBe(0);
});

it('does not fold files onto a text summary card', () => {
  const anchor = related('$summary', {
    ...text,
    'io.mindroom.thread_summary': { version: 1, summary: 'Summary' },
  });
  const peer = related('$file', file);
  expect(projectAttachmentSends(makeRoom(), [anchor, peer], relatedAttachments).sends).toEqual([]);
});

it('keeps eligible related files grouped without taking over a sibling reserved by the view', () => {
  const room = makeRoom();
  const anchor = related('$text', text);
  const audio = related('$audio', {
    msgtype: 'm.audio',
    body: 'Audio',
    url: 'mxc://example.org/audio',
  });
  const photo = related('$photo', file);
  const rows = [anchor, audio, photo];
  const isHidden = (event: MatrixEvent) => event === audio;
  const plan = attachmentSendRows({ room, rows, isHidden, relatedAttachments });
  expect(plan.byAnchor.get('$text')?.members).toEqual([anchor, photo]);
  expect([...plan.hiddenEventIds]).toEqual(['$photo']);
  expect(hiddenBeforeAttachmentSendFolding(plan, isHidden)(audio)).toBe(true);
  expect(projectAttachmentSends(room, rows, relatedAttachments).sends[0]?.members).toEqual(rows);
});

it('keeps the drawn caption’s newer bundled edit without reordering loaded media', async () => {
  const room = makeRoom();
  const first = related('$first', file);
  const stale = related('$text', text);
  const last = related('$last', file);
  const bundle = (ts: number, body: string) => ({
    'm.relations': {
      'm.replace': {
        ...RELATED_MESSAGE,
        event_id: `$edit-${ts}`,
        origin_server_ts: ts,
        content: {
          ...text,
          body: `* ${body}`,
          'm.new_content': { ...text, body },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$text' },
        },
      },
    },
  });
  stale.setUnsigned(bundle(8, 'Old caption'));
  const drawn = new MatrixEvent({ ...stale.event, unsigned: bundle(9, 'New caption') });
  await room.addLiveEvents([first, stale, last], { addToState: false });
  const rows = [drawn, last];
  const { byAnchor } = attachmentSendRows({
    room,
    rows,
    relatedAttachments,
    loadedPeers: loadedRoomAttachmentSiblings(room, rows, [KEY]),
  });
  const group = byAnchor.get('$text')!;
  const edit = getEditedEvent('$text', group.caption!, room.getUnfilteredTimelineSet());
  expect(edit?.getId()).toBe('$edit-9');
  expect(group.members).toEqual([drawn, first, last]);
});

it('keeps loaded media in order across windows, including disconnected room history', () => {
  const first = related('$first', file);
  const anchor = related('$text', text);
  const last = related('$last', file);
  const detached = related('$detached', file);
  const loaded = [first, anchor, last];
  const room = makeRoom();
  const set = room.getUnfilteredTimelineSet();
  const live = set.getLiveTimeline();
  const older = new EventTimeline(set);
  const disconnected = new EventTimeline(set);
  live.getEvents().push(anchor, last);
  older.getEvents().push(first);
  disconnected.getEvents().push(detached);
  live.setNeighbouringTimeline(older, Direction.Backward);
  older.setNeighbouringTimeline(live, Direction.Forward);
  vi.spyOn(set, 'getTimelines').mockReturnValue([live, disconnected, older]);
  const plan = (rows: MatrixEvent[], orderedRows?: MatrixEvent[], keepIds?: Set<string>) =>
    attachmentSendRows({
      room,
      rows,
      relatedAttachments,
      keepIds,
      loadedPeers: loadedRoomAttachmentSiblings(room, rows, [KEY], orderedRows),
    });
  expect(plan([last]).hiddenEventIds.size).toBe(0);
  const reveal = new Set(['$detached']);
  expect(plan([anchor], undefined, reveal).byAnchor.get('$text')?.members).toEqual([
    anchor,
    first,
    last,
  ]);
  const revealedRows = [...loaded, detached];
  const revealed = plan(revealedRows, loaded, reveal);
  expect([...revealed.hiddenEventIds]).toEqual(['$first', '$last']);
  expect(revealed.anchorByTail.has('$detached')).toBe(false);
  expect(expandAttachmentSendRows(revealedRows, revealed)).toEqual([anchor, first, last, detached]);
  for (const rows of [[anchor], loaded.slice(1), loaded]) {
    expect(expandAttachmentSendRows(rows, plan(rows, loaded))).toEqual([
      anchor,
      first,
      last,
      detached,
    ]);
  }
});
