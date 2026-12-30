// @vitest-environment jsdom
import { createClient, EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { planPasteAttachments } from '../messages/pasteAttachments';
import { fetchUrlPreview } from '../messages/url-preview/urlPreviewCache';
import { foldMountedTimelineRowContexts } from './timelineRowFold';
import { attachmentSendRows } from './attachmentSendRows';
import {
  roomTimelineRowSizing,
  threadTimelineRowSizing,
  type RoomRowSizingOptions,
} from './roomTimelineRows';

const message = (body: string, id = '$first', extra: Record<string, unknown> = {}) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.message',
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: 'm.text', body, ...extra },
  });

describe('timeline row sizing', () => {
  it('keeps the following author and prices a notice without speech chrome', () => {
    const rows = [
      message('Before'),
      message('Archive opened', '$activity'),
      message('After', '$after'),
    ];
    const readHistoricalActivity = (event: MatrixEvent) =>
      event === rows[1] ? 'Archive opened' : undefined;
    const opts = {
      replyPolicy: {},
      compactLayout: false,
      chronologicalRoom: true,
      roomRowsRef: { current: rows },
    };
    const normal = roomTimelineRowSizing(opts);
    const notices = roomTimelineRowSizing({ ...opts, readHistoricalActivity });
    expect(notices.estimateSize(1)).toBeLessThan(normal.estimateSize(1));
    expect(notices.estimateSize(2)).toBeGreaterThan(normal.estimateSize(2));

    for (const indexes of [[0, 1, 2], [2]]) {
      const context = foldMountedTimelineRowContexts({
        indexes,
        getEvent: (index) => rows[index],
        breaksAuthorGroup: (event) => readHistoricalActivity(event) !== undefined,
      });
      expect(context.get(2)?.collapse).toBe(false);
      expect(context.get(2)?.dayDivider).toBe(false);
    }
  });

  it('estimates historical joins from the localized sentence, not the original body', () => {
    const roomRowsRef = { current: [message('raw')] };
    const opts = {
      replyPolicy: {},
      compactLayout: true,
      chronologicalRoom: true,
      roomRowsRef,
      wrapChars: 20,
    };
    const join = roomTimelineRowSizing({
      ...opts,
      readHistoricalActivity: () => ({
        kind: 'join',
        sentence: ['', 'river', ' ist dem Raum beigetreten'],
      }),
    });
    const notice = roomTimelineRowSizing({
      ...opts,
      readHistoricalActivity: () => 'river ist dem Raum beigetreten',
    });
    expect(join.estimateSize(0)).toBe(notice.estimateSize(0));
  });

  it.each([
    { readingLayout: false, headerPx: 60 },
    { readingLayout: true, headerPx: 68 },
  ])(
    'estimates a $headerPx px header in both lists with readingLayout=$readingLayout',
    ({ readingLayout, headerPx }) => {
      const rows = [message('hello')];
      const options = { replyPolicy: {}, compactLayout: false, coarsePointer: true, readingLayout };
      const room = roomTimelineRowSizing({ ...options, roomRowsRef: { current: rows } });
      const thread = threadTimelineRowSizing({ ...options, threadEvents: rows });
      const rowPx = 8 + 22 + headerPx;

      expect(room.estimateSize(0)).toBe(rowPx + 0.5); // Room's unmeasured row offset.
      expect(thread.estimateSize(0)).toBe(rowPx - 12); // Halve the author gap and trim padding.
    }
  );

  it.each([false, true])(
    'prices the first date and author in a sliced room (compact=%s)',
    (compactLayout) => {
      const rows = [message('Notes', '$earlier'), message('Notes', '$shown')];
      const estimate = (hidden: boolean) =>
        roomTimelineRowSizing({
          replyPolicy: {},
          compactLayout,
          chronologicalRoom: true,
          roomRowsRef: { current: rows },
          activeRangeRef: { current: { start: 1, end: 2 } },
          hiddenIds: hidden ? new Set(['$earlier']) : undefined,
        }).estimateSize(0);
      expect(estimate(true)).toBe(estimate(false) + 26);
    }
  );

  it('skips a hidden row for authors without grouping past the room slice', () => {
    const hidden = new MatrixEvent({
      ...message('Hidden', '$hidden').event,
      sender: '@bob:example.org',
    });
    const rows = [message('Earlier', '$earlier'), hidden, message('Visible', '$visible')];
    const estimate = (start: number) =>
      roomTimelineRowSizing({
        replyPolicy: {},
        compactLayout: false,
        chronologicalRoom: true,
        hasRoomLeadingTile: true,
        roomRowsRef: { current: rows },
        activeRangeRef: { current: { start, end: rows.length } },
        hiddenIds: new Set(['$hidden']),
      }).estimateSize(rows.length - start);

    // In both slices the prior visible row seeds the date. Only the wider slice groups with it.
    expect(estimate(0)).toBe(26.5);
    expect(estimate(1)).toBe(60.5);
  });

  it('prices a quote when an annotation interrupts an adjacent attachment reply', () => {
    const anchor = message('Caption', '$anchor');
    const tail = message('File', '$tail');
    const answer = message('Answer', '$reply', {
      'm.relates_to': { 'm.in_reply_to': { event_id: '$tail' } },
    });
    const attachmentSends = {
      byAnchor: new Map(),
      anchorByTail: new Map([['$tail', '$anchor']]),
      hiddenEventIds: new Set(['$tail']),
    };
    const estimate = (after: MatrixEvent, interrupted: boolean) =>
      roomTimelineRowSizing({
        compactLayout: false,
        replyPolicy: { attachmentSends },
        hiddenIds: attachmentSends.hiddenEventIds,
        hasContentAfter: (event) => interrupted && event === anchor,
        roomRowsRef: { current: [anchor, tail, after] },
      }).estimateSize(2);
    const plain = message('Answer', '$reply');
    expect(estimate(answer, false)).toBe(estimate(plain, false));
    expect(estimate(answer, true) - estimate(plain, true)).toBe(24);
  });

  it.each(['room', 'thread'])('honors the live manual fold override in the %s list', (list) => {
    const rows = [message('line\n'.repeat(11) + 'last line')];
    const manualExpansionState = new Map<string, boolean>();
    const options = {
      replyPolicy: {},
      compactLayout: false,
      coarsePointer: true,
      manualExpansionState,
    };
    const room = list === 'room';
    const { estimateSize } = room
      ? roomTimelineRowSizing({ ...options, roomRowsRef: { current: rows } })
      : threadTimelineRowSizing({ ...options, threadEvents: rows });
    const chrome = room ? 68.5 : 56;

    expect(estimateSize(0)).toBe(chrome + 176);
    manualExpansionState.set('$first', true);
    expect(estimateSize(0)).toBe(chrome + 264);
    manualExpansionState.delete('$first');
    expect(estimateSize(0)).toBe(chrome + 176);
  });

  it('bypasses the fold only while the caption has inline pastes in either list', () => {
    const caption = message('line\n'.repeat(11) + 'last line');
    const rows = [caption];
    const options = { replyPolicy: {}, compactLayout: false, coarsePointer: true };
    const attachment = {
      id: 'paste-123456',
      fileName: 'paste.txt',
      mxcUri: 'mxc://example.org/p',
      mimeType: 'text/plain',
    };
    const paste = { event: new MatrixEvent({ event_id: '$paste' }), attachment };
    const pasteAttachments = {
      byCaption: new Map([['$first', new Map([[attachment.id, paste]])]]),
      hiddenEventIds: new Set<string>(),
    };
    const room = { ...options, roomRowsRef: { current: rows } };
    const thread = { ...options, threadEvents: rows };

    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
    expect(
      roomTimelineRowSizing({ ...room, replyPolicy: { pasteAttachments } }).estimateSize(0)
    ).toBe(68.5 + 264 + 155);
    expect(roomTimelineRowSizing(room).estimateSize(0)).toBe(68.5 + 176);
    const threadChrome = 56;
    expect(threadTimelineRowSizing(thread).estimateSize(0)).toBe(threadChrome + 176);
    expect(
      threadTimelineRowSizing({ ...thread, replyPolicy: { pasteAttachments } }).estimateSize(0)
    ).toBe(threadChrome + 264 + 155);
    expect(threadTimelineRowSizing(thread).estimateSize(0)).toBe(threadChrome + 176);

    const zoom = { foldedBodyPx: 220 };
    expect(roomTimelineRowSizing({ ...room, ...zoom }).estimateSize(0)).toBe(68.5 + 220);
    expect(threadTimelineRowSizing({ ...thread, ...zoom }).estimateSize(0)).toBe(
      threadChrome + 220
    );
  });
});

it.each(['room', 'thread'])('prices a separate edited caption in %s', async (list) => {
  const marker = { id: 'paste-123456', fileName: 'mindroom-paste-123456.txt', chars: 2000 };
  const url = 'https://example.org/guide';
  const body = `${url}\n${'line\n'.repeat(20)}\n${createPasteMarker(marker)}`;
  const part = (index: number, role: 'attachment' | 'caption') => ({
    [SUBMISSION_CONTENT_KEY]: { id: 'send', version: 2, index, total: 3, role, more: index < 2 },
    ...(index > 0 && { 'm.relates_to': { rel_type: 'm.thread', event_id: '$first' } }),
  });
  const anchor = message(marker.fileName, '$first', {
    ...part(0, 'attachment'),
    msgtype: 'm.file',
    url: 'mxc://example.org/paste',
  });
  const photo = message('photo', '$photo', {
    ...part(1, 'attachment'),
    msgtype: 'm.image',
    url: 'mxc://example.org/photo',
    info: { w: 250, h: 200 },
  });
  const originalBody = 'original line\n'.repeat(11) + 'last line';
  const caption = message(originalBody, '$caption', part(2, 'caption'));
  const ordinary = message(body, '$caption');
  const room = new Room(
    anchor.getRoomId()!,
    createClient({ baseUrl: 'https://example.org' }),
    anchor.getSender()!
  );
  const threadSet = new EventTimelineSet(room, {});
  const children = [photo, caption];
  const thread = { events: children, timelineSet: threadSet } as ReturnType<Room['getThread']>;
  vi.spyOn(room, 'getThread').mockImplementation((id) => (id === '$first' ? thread : null));
  caption.makeReplaced(
    new MatrixEvent({
      ...caption.event,
      event_id: '$unreadable-edit',
      type: 'm.room.encrypted',
      content: {
        ciphertext: 'sample',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$caption' },
      },
    })
  );
  expect(caption.getContent()).toEqual({});

  const rows = list === 'room' ? [anchor] : [anchor, ...children];
  const sends = attachmentSendRows({ room, rows, includeNativeChildren: list === 'room' });
  expect(sends.byAnchor.get('$first')?.caption).toBe(caption);
  const grouped = { replyPolicy: { attachmentSends: sends }, hiddenIds: sends.hiddenEventIds };
  const manualExpansionState = new Map([
    ['$first', false],
    ['$caption', true],
  ]);
  const timelineSet = room.getUnfilteredTimelineSet();
  const size = (events: MatrixEvent[], options: Partial<RoomRowSizingOptions> = {}) => {
    const common = {
      replyPolicy: {},
      compactLayout: false,
      coarsePointer: true,
      manualExpansionState,
      ...options,
    };
    return list === 'room'
      ? roomTimelineRowSizing({
          timelineSet,
          ...common,
          roomRowsRef: { current: events },
          roomWindowRows: events,
        })
      : threadTimelineRowSizing({
          ...common,
          threadEvents: events,
          getRowTimelineSet: () => threadSet,
        });
  };
  const row = size(rows, grouped);
  expect(row.estimateSize(0)).toBe(size([message(originalBody, '$caption')]).estimateSize(0) + 56);

  threadSet.relations.aggregateChildEvent(
    message('* edited', '$edit', {
      'm.new_content': ordinary.getContent(),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$caption' },
    }),
    threadSet
  );
  expect(row.estimateSize(0)).toBe(size([ordinary]).estimateSize(0) + 56);
  expect(row.getItemKey(0)).toBe('$first');
  if (list === 'thread') expect([row.estimateSize(1), row.estimateSize(2)]).toEqual([0, 0]);
  manualExpansionState.set('$caption', false);
  const foldedPx = row.estimateSize(0);
  expect(foldedPx).toBe(size([ordinary]).estimateSize(0) + 56);

  const pasteAttachments = planPasteAttachments({
    events: [anchor, photo, caption],
    getContent: (event) => (event === caption ? ordinary : event).getContent(),
    isHidden: () => false,
    keepFile: () => false,
  });
  expect(pasteAttachments.hiddenEventIds.has('$first')).toBe(true);
  const preview = {
    'og:title': 'Field guide',
    'og:description': 'Notes from the ridge.',
    'og:type': 'website',
    'og:url': url,
  };
  const urlPreviewCacheOwner = { getUrlPreview: () => Promise.resolve(preview) };
  const inline = { replyPolicy: { pasteAttachments }, urlPreviewCacheOwner };
  const groupedInlineOpts = {
    ...grouped,
    ...inline,
    replyPolicy: { ...grouped.replyPolicy, pasteAttachments },
  };
  const ordinaryInline = size([ordinary], inline);
  const groupedInline = size(rows, groupedInlineOpts);
  const coldPx = ordinaryInline.estimateSize(0);
  expect(groupedInline.estimateSize(0)).toBe(coldPx + 200);
  await fetchUrlPreview(urlPreviewCacheOwner, url, ordinary.getTs());
  // The same caption puts its warm preview outside the fold when it owns the row.
  const standalone = size([caption], { timelineSet: threadSet, urlPreviewCacheOwner });
  const warmStandalonePx = standalone.estimateSize(0);
  expect(warmStandalonePx).toBeGreaterThan(foldedPx - 56);
  expect(size(rows, { ...grouped, urlPreviewCacheOwner }).estimateSize(0)).toBe(foldedPx);
  expect(standalone.estimateSize(0)).toBe(warmStandalonePx);

  const warmPx = ordinaryInline.estimateSize(0);
  expect(warmPx).toBeGreaterThan(coldPx);
  expect(groupedInline.estimateSize(0)).toBe(warmPx + 200);

  if (list === 'room') {
    const compact = { compactLayout: true };
    expect(size(rows, { ...grouped, ...compact }).estimateSize(0)).toBe(96);
    expect(size(rows, { ...groupedInlineOpts, ...compact }).estimateSize(0)).toBe(96 + 155);
  }
});

it.each(['related', 'captionless'])('keeps %s anchor pricing unchanged', (kind) => {
  const file = { msgtype: 'm.file', url: 'mxc://example.org/file' };
  const anchor = message('caption or file', '$first', kind === 'related' ? {} : file);
  const caption = kind === 'related' ? anchor : undefined;
  const members = [anchor, message('file', '$second', file)];
  const attachmentSends = {
    byAnchor: new Map([['$first', { anchor, caption, members }]]),
    anchorByTail: new Map(),
    hiddenEventIds: new Set<string>(),
  };
  const opts = { replyPolicy: {}, compactLayout: false, roomRowsRef: { current: members } };
  const ordinary = roomTimelineRowSizing(opts).estimateSize(0);
  expect(roomTimelineRowSizing({ ...opts, replyPolicy: { attachmentSends } }).estimateSize(0)).toBe(
    ordinary
  );
});
