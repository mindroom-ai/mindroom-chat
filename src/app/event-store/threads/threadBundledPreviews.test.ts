import {
  FeatureSupport,
  MatrixClient,
  MatrixEvent,
  ReceiptType,
  Room,
  Thread,
  type IEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildThreadRecord } from './threadRecord';
import { getLatestVisibleReply } from './roomThreadList';
import { matchesThreadPeopleFilter } from './threadPeopleFilter';
import { resolveThreadPresentationSnapshot } from './threadPresentation';
import type { ThreadSource } from './threadRevision';
import { MINDROOM_SECRET_REQUEST_KEY } from '../../matrix/protocol/secretRequest';
import {
  secretRequestEditContent,
  secretRequestPayload,
} from '../../matrix/protocol/secretRequest.test.shared';
import { getBundledThreadPreviews, getThreadPreviewRevisionTs } from './threadBundledPreviews';
import { hasLoadedEveryThreadReply } from './threadUtils';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { buildCompactThreadCardViewModelFromRecord } from '../../threads/overview/compactThreadCardViewModel';
import { buildThreadHeaderViewModelFromRecord } from '../../threads/threadHeaderViewModel';
import { buildCrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import titleLastSummary from './fixtures/thread-summary-title-last.json';
import continuedSummary from './fixtures/thread-summary-continued.json';
import markedReplySummary from './fixtures/thread-summary-marked-reply.json';

const roomId = '!board:example.org';
const userId = '@reader:example.org';
const author = '@helper:example.org';
const rootId = '$question';
const reply = (id: string, body: string, ts: number, title = false): IEvent => ({
  event_id: id,
  sender: author,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    msgtype: title ? 'm.notice' : 'm.text',
    body,
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    ...(title ? { 'io.mindroom.thread_summary': { version: 1, summary: body } } : {}),
  },
});

// Recorded PR #143 envelope: embedded events omit room_id; reply edits are bundled.
const summaryShape = () => {
  const title = reply('$title', 'Launch checklist', 3000, true);
  const latestReply = reply('$reply', 'Draft answer', 2000);
  latestReply.unsigned = {
    'm.relations': {
      'm.replace': {
        ...reply('$edit', '* Final answer with dates', 4000),
        content: {
          msgtype: 'm.text',
          body: '* Final answer with dates',
          'm.new_content': { msgtype: 'm.text', body: 'Final answer with dates' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        },
      },
    },
  };
  return {
    count: 2,
    current_user_participated: true,
    latest_event: title,
    'io.mindroom.title': title,
    'io.mindroom.latest_reply': latestReply,
  };
};

const fixture = (bundle: Partial<ReturnType<typeof summaryShape>> = summaryShape()) => {
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.member',
      state_key: author,
      sender: author,
      room_id: roomId,
      content: { membership: 'join', displayname: 'helper' },
    }),
  ]);
  const root = new MatrixEvent({
    event_id: rootId,
    room_id: roomId,
    sender: userId,
    type: 'm.room.message',
    origin_server_ts: 1000,
    content: { msgtype: 'm.text', body: 'Please review the plan' },
    unsigned: { 'm.relations': { 'm.thread': bundle } },
  });
  return { room, root, mx };
};

const presentation = (room: Room, root: MatrixEvent, events: MatrixEvent[] = []) =>
  resolveThreadPresentationSnapshot({
    room,
    threadRootId: rootId,
    rootEvent: root,
    thread: { room, rootEvent: root, events },
  });

describe('fresh-device bundled thread presentation', () => {
  // Responses of the merged server (v1.9.4-mindroom.29): disposable IDs normalized, age and
  // transaction IDs removed. A member who never replied sent each title; the marked-reply case's
  // latest reply is an m.text with an io.mindroom.thread_summary marker.
  it.each([titleLastSummary, continuedSummary, markedReplySummary])(
    'reads a recorded server bundle',
    (rawRoot) => {
      const { room } = fixture();
      const value = presentation(room, new MatrixEvent(rawRoot));
      expect(value.summaryText).toBe('Release checklist and launch dates');
      expect(value.latestReplyPreviewText).toBe(
        'The release checklist is ready. Review the dates, confirm the rollout window, and share the final plan.'
      );
      expect(value.lastSenderId).toBe(author);
      expect(room.getThread(rootId)).toBeNull();
    }
  );
  it('shows a title and edited conversational preview without loading the thread', () => {
    const { room, root, mx } = fixture();
    const record = buildThreadRecord({ room, threadRootId: rootId, threadRootEvent: root });
    expect(record.presentation.summaryText).toBe('Launch checklist');
    expect(record.presentation.latestReplyPreviewText).toBe('Final answer with dates');
    expect(record.presentation.lastSenderId).toBe(author);
    expect(room.getThread(rootId)).toBeNull();
    const card = buildCompactThreadCardViewModelFromRecord({
      record,
      room,
      mx,
      useAuthentication: false,
    });
    expect(card.titleText).toBe('Launch checklist');
    expect(card.previewText).toBe('helper: Final answer with dates');
    expect(
      buildThreadHeaderViewModelFromRecord({
        record,
        canEdit: false,
        availableTags: [],
        pickerDisabled: true,
      }).summaryText
    ).toBe('Launch checklist');
    expect(
      buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: rootId,
        threadRootEvent: root,
      })?.summaryText
    ).toBe('Launch checklist');
  });

  it('keeps newer live titles and replies, including edits to the bundled reply', () => {
    const { room, root } = fixture();
    const liveTitle = new MatrixEvent({
      ...reply('$new-title', 'Updated checklist', 6000, true),
      room_id: roomId,
    });
    const liveReply = new MatrixEvent({
      ...reply('$new-reply', 'Newer answer', 5000),
      room_id: roomId,
    });
    const value = presentation(room, root, [liveReply, liveTitle]);
    expect(value.summaryText).toBe('Updated checklist');
    expect(value.latestReplyPreviewText).toBe('Newer answer');
    const edited = new MatrixEvent({ ...reply('$reply', 'Draft answer', 2000), room_id: roomId });
    edited.makeReplaced(
      new MatrixEvent({
        ...reply('$live-edit', '* Live edited answer', 7000),
        room_id: roomId,
        content: {
          'm.new_content': { msgtype: 'm.text', body: 'Live edited answer' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        },
      })
    );
    expect(presentation(room, root, [edited]).latestReplyPreviewText).toBe('Live edited answer');
  });

  it('keeps a newer cached title and reply', () => {
    const { room, root } = fixture();
    const record = buildThreadRecord({
      room,
      threadRootId: rootId,
      threadRootEvent: root,
      summaryInfo: { summaryText: 'Cached checklist', eventTs: 9000 },
      history: {
        activity: 8000,
        reply: {
          eventId: '$cached',
          ts: 8000,
          text: 'Cached answer',
          senderId: '@writer:example.org',
        },
      },
    });
    expect(record.presentation.summaryText).toBe('Cached checklist');
    expect(record.presentation.latestReplyPreviewText).toBe('Cached answer');
    expect(record.presentation.lastSenderId).toBe('@writer:example.org');
  });

  it('gets the title even when latest_event has moved on to a reply', () => {
    const shape = summaryShape();
    shape.latest_event = reply('$continued', 'Later conversation', 5000);
    const { room, root } = fixture(shape);
    expect(presentation(room, root).summaryText).toBe('Launch checklist');
  });

  it.each([
    { ts: 4000, expected: '$listed-title' },
    { ts: 2000, expected: '$title' },
  ])('chooses the newer of the root and loaded thread titles ($expected)', ({ ts, expected }) => {
    const { room, root } = fixture();
    const thread = room.createThread(rootId, root, [], false);
    thread.initialEventsFetched = true;
    thread.serverThreadSummary = {
      ...summaryShape(),
      ...{ 'io.mindroom.title': reply('$listed-title', 'Updated checklist', ts, true) },
    };
    const previews = getBundledThreadPreviews(room, root);
    expect(previews.title?.getId()).toBe(expected);
    expect(previews).not.toHaveProperty('source');
    const evidence = { bundle: undefined, through: 0 };
    expect(getBundledThreadPreviews(room, root, evidence)).toEqual({
      source: evidence,
      title: undefined,
      reply: undefined,
    });
  });

  it('recovers the root title when only the detached page removes the newer listed title', () => {
    const { room, root } = fixture();
    const thread = room.createThread(rootId, root, [], false);
    thread.initialEventsFetched = true;
    thread.serverThreadSummary = {
      ...summaryShape(),
      ...{ 'io.mindroom.title': reply('$listed-title', 'Updated checklist', 4000, true) },
    };
    const options = { room, rootEvent: root, threadRootId: rootId };
    expect(resolveThreadPresentationSnapshot(options).summaryInfo?.eventId).toBe('$listed-title');
    expect(
      resolveThreadPresentationSnapshot({ ...options, page: { removed: ['$listed-title'] } })
        .summaryInfo
    ).toMatchObject({ eventId: '$title', summaryText: 'Launch checklist' });
  });

  it('does not use a listed title after redaction or in an encrypted room', () => {
    const { room, root } = fixture({});
    const thread = room.createThread(rootId, root, [], false);
    thread.initialEventsFetched = true;
    thread.serverThreadSummary = summaryShape();
    expect(getBundledThreadPreviews(room, root).title?.getId()).toBe('$title');
    room.redactedBundledEdits.add('$title');
    expect(getBundledThreadPreviews(room, root).title).toBeUndefined();
    room.redactedBundledEdits.delete('$title');
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    expect(getBundledThreadPreviews(room, root).title).toBeUndefined();
  });

  it('does not let a later cached title make an older cached reply win', () => {
    const { room, root } = fixture();
    const record = buildThreadRecord({
      room,
      threadRootId: rootId,
      threadRootEvent: root,
      history: {
        activity: 9000,
        reply: {
          eventId: '$cached',
          ts: 1500,
          text: 'Old cached answer',
          senderId: '@old:example.org',
        },
      },
    });
    expect(record.presentation.latestReplyPreviewText).toBe('Final answer with dates');
    expect(record.presentation.lastSenderId).toBe(author);
  });

  it.each([
    { bundledEdited: false, cachedTs: 1500, cachedEditTs: 5000, expected: 'Bundled answer' },
    { bundledEdited: true, cachedTs: 2500, cachedEditTs: undefined, expected: 'Cached answer' },
  ])('orders different reply IDs by activity (bundled edit: $bundledEdited)', (test) => {
    const { bundledEdited, cachedTs, cachedEditTs, expected } = test;
    const shape = summaryShape();
    if (!bundledEdited) shape['io.mindroom.latest_reply'] = reply('$reply', 'Bundled answer', 2000);
    const { room, root } = fixture(shape);
    const record = buildThreadRecord({
      room,
      threadRootId: rootId,
      threadRootEvent: root,
      history: {
        reply: {
          eventId: '$cached',
          ts: cachedTs,
          edit:
            cachedEditTs === undefined ? undefined : { eventId: '$cached-edit', ts: cachedEditTs },
          text: 'Cached answer',
        },
      },
    });
    expect(record.presentation.latestReplyPreviewText).toBe(expected);
  });

  it('uses a newer bundle over an older loaded reply and cached title', () => {
    const { room, root } = fixture();
    const old = new MatrixEvent({ ...reply('$old', 'Old answer', 1500), room_id: roomId });
    expect(presentation(room, root, [old]).latestReplyPreviewText).toBe('Final answer with dates');
    expect(
      buildThreadRecord({
        room,
        threadRootId: rootId,
        threadRootEvent: root,
        summaryInfo: { summaryText: 'Old title', eventTs: 2500 },
      }).presentation.summaryText
    ).toBe('Launch checklist');
  });

  it('does not use namespaced plaintext in encrypted rooms', () => {
    const { room, root } = fixture();
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: '$encryption',
        room_id: roomId,
        sender: userId,
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
    ]);
    const value = presentation(room, root);
    expect(value.summaryText).toBeUndefined();
    expect(value.latestReplyPreviewText).toBeUndefined();
  });

  const quietReply = () => {
    const draft = reply('$quiet', 'Private draft', 3000);
    Object.assign(draft.content, {
      msgtype: 'm.notice',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.quiet_progress': true,
      'io.mindroom.suppress_push': true,
    });
    return draft;
  };

  it('keeps the bundled unedited public reply visible and unread when the SDK only knows the quiet reply', () => {
    const earlier = { ...reply('$earlier', 'Public finding', 2000), sender: '@writer:example.org' };
    const { room, root, mx } = fixture({
      count: 2,
      latest_event: quietReply(),
      'io.mindroom.latest_reply': earlier,
    });
    const support = Thread.hasServerSideSupport;
    const threads = vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    setKnownMindroomAgents(userId, new Set([author]));
    try {
      room.processThreadRoots([root], false);
      const thread = room.getThread(rootId)!;
      expect(thread.replyToEvent?.getId()).toBe('$quiet');
      expect(thread.findEventById('$earlier')).toBeUndefined();
      const record = () => buildThreadRecord({ room, threadRootId: rootId, currentUserId: userId });
      const card = () =>
        buildCompactThreadCardViewModelFromRecord({
          record: record(),
          room,
          mx,
          useAuthentication: false,
        });
      expect(card().previewText).toContain('Public finding');
      expect(card().isUnread).toBe(true);
      expect.soft(record().status.lastActivityTs).toBe(2000);
      expect.soft(getLatestVisibleReply(thread)?.getId()).toBe('$earlier');
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: roomId,
          content: {
            $earlier: { [ReceiptType.Read]: { [userId]: { ts: 4100, thread_id: rootId } } },
          },
        })
      );
      expect(card().isUnread).toBe(false);
      // The same wire flags on a non-agent's reply cannot hide that newer unread reply.
      setKnownMindroomAgents(userId, new Set());
      expect(card().isUnread).toBe(true);
      expect(card().previewText).toContain('Private draft');
    } finally {
      Thread.hasServerSideSupport = support;
      threads.mockRestore();
      setKnownMindroomAgents(userId, new Set());
    }
  });

  it('does not make a quiet-only sender a contributor on a loaded thread card', async () => {
    const { room, root, mx } = fixture({ count: 1 });
    const support = Thread.hasServerSideSupport;
    const threads = vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    Thread.hasServerSideSupport = FeatureSupport.None;
    const draft = new MatrixEvent({ ...quietReply(), room_id: roomId });
    try {
      room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      const thread = room.createThread(rootId, root, [draft], false);
      const writer = '@writer:example.org';
      const record = () =>
        buildThreadRecord({
          room,
          threadRootId: rootId,
          threadRootEvent: root,
          fallbackParticipantIds: [writer],
        });
      const avatars = (value: ReturnType<typeof record>) =>
        buildCompactThreadCardViewModelFromRecord({
          record: value,
          room,
          mx,
          useAuthentication: false,
        }).participants.map(({ userId: id }) => id);
      const before = record();
      expect(avatars(before)).toContain(author);
      expect(matchesThreadPeopleFilter(before, [author])).toBe(true);
      setKnownMindroomAgents(userId, new Set([author]));
      const after = record();
      expect(avatars(after)).toEqual([writer, userId]);
      expect(after.presentation.replyParticipantIds).toEqual([writer]);
      expect(matchesThreadPeopleFilter(after, [author])).toBe(false);
      expect(matchesThreadPeopleFilter(after, [writer])).toBe(true);
      // One reported reply plus the SDK's newly loaded quiet reply still count as two.
      expect(thread.length).toBe(2);
      expect(after.status.replyCount).toBe(2);
      expect(after.presentation.messageCount).toBe(2);

      const publicReply = new MatrixEvent({
        ...reply('$public', 'Public finding', 4000),
        room_id: roomId,
      });
      await room.addLiveEvents([publicReply], { addToState: false });
      const posted = record();
      expect(avatars(posted)).toContain(author);
      expect(matchesThreadPeopleFilter(posted, [author])).toBe(true);
    } finally {
      Thread.hasServerSideSupport = support;
      threads.mockRestore();
      setKnownMindroomAgents(userId, new Set());
    }
  });

  it('drops a bundled reply once the device knows newer thread events than the bundle', () => {
    // The root was listed while the reply was a placeholder; the SDK has followed the thread since.
    const shape = summaryShape();
    const placeholder = reply('$reply', 'Thinking...', 2000);
    shape.latest_event = placeholder;
    shape['io.mindroom.latest_reply'] = placeholder;
    const { room, root } = fixture(shape);
    const live = new MatrixEvent({ ...placeholder, room_id: roomId });
    live.makeReplaced(
      new MatrixEvent({
        ...reply('$step', '* Checking the notes', 3000),
        room_id: roomId,
        content: {
          'm.new_content': { msgtype: 'm.text', body: 'Checking the notes' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        },
      })
    );
    const read = (replyToEvent: MatrixEvent) =>
      resolveThreadPresentationSnapshot({
        room,
        threadRootId: rootId,
        rootEvent: root,
        thread: { rootEvent: root, events: [], replyToEvent },
      });
    // A newer revision of the bundle's latest event.
    expect(read(live).latestReplyPreviewText).toBe('Checking the notes');
    // A newer thread event: the placeholder is no longer the latest reply anyone knows.
    const title = new MatrixEvent({
      ...reply('$late-title', 'Notes', 4000, true),
      room_id: roomId,
    });
    expect(read(title).latestReplyPreviewText).toBeUndefined();
  });

  it('dates the bundle’s latest event by its own sender’s edit only', () => {
    const latest = (editSender: string) => {
      const shape = summaryShape();
      shape.latest_event = {
        ...reply('$reply', 'Thinking...', 2000),
        unsigned: {
          'm.relations': { 'm.replace': { ...reply('$edit', '* Done', 5000), sender: editSender } },
        },
      };
      const { room, root } = fixture(shape);
      return getBundledThreadPreviews(room, root).latest;
    };

    expect(latest('@other:example.org')).toEqual({ id: '$reply', ts: 2000 });
    expect(latest(author)).toEqual({ id: '$reply', ts: 5000 });
  });

  it('reads titles and replies as the server sorts them, whoever sent the title', () => {
    // Any member's m.notice with a truthy marker is a title; every other thread event is a reply.
    const shape = summaryShape();
    const titler = '@reviewer:example.org';
    shape['io.mindroom.title'] = {
      ...reply('$title', 'Launch checklist', 3000, true),
      sender: titler,
    };
    const marked = reply('$marked', 'Answer with dates', 2500);
    marked.content['io.mindroom.thread_summary'] = { version: 1, summary: 'Not a title' };
    shape['io.mindroom.latest_reply'] = marked;
    const { room, root } = fixture(shape);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.power_levels',
        state_key: '',
        sender: userId,
        room_id: roomId,
        content: { users: { [userId]: 100 }, users_default: 0, events_default: 0 },
      }),
    ]);
    expect(presentation(room, root).summaryText).toBe('Launch checklist');
    expect(presentation(room, root).latestReplyPreviewText).toBe('Answer with dates');

    // A marker added by an edit does not make a title, and a legacy notice is no reply.
    const edited = reply('$edited', 'Plain note', 3000);
    edited.unsigned = {
      'm.relations': {
        'm.replace': {
          ...reply('$edit-marker', '* Edited note', 3100),
          content: {
            'm.new_content': {
              msgtype: 'm.notice',
              body: 'Edited note',
              'io.mindroom.thread_summary': { version: 1, summary: 'Edited note' },
            },
            'm.relates_to': { rel_type: 'm.replace', event_id: '$edited' },
          },
        },
      },
    };
    const legacy = reply('$legacy', 'Legacy title', 2500);
    legacy.content = { ...legacy.content, msgtype: 'm.notice', 'io.mindroom.thread_summary': true };
    const odd = summaryShape();
    odd['io.mindroom.title'] = edited;
    odd['io.mindroom.latest_reply'] = legacy;
    const other = fixture(odd);
    expect(presentation(other.room, other.root).summaryText).toBeUndefined();
    expect(presentation(other.room, other.root).latestReplyPreviewText).toBeUndefined();
  });

  it('reads a notice with any truthy marker as the bundled title, as the server sorts it', () => {
    // The server (mindroom-tuwunel #149) bundles a notice as the title when its marker is truthy.
    const titled = (marker: unknown) => {
      const shape = summaryShape();
      const title = reply('$title', 'Older style title', 3000);
      title.content = {
        ...title.content,
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': marker,
      };
      shape['io.mindroom.title'] = title;
      const { room, root } = fixture(shape);
      return presentation(room, root).summaryText;
    };
    for (const marker of [true, 'yes', 1, ['summary']]) {
      expect(titled(marker)).toBe('Older style title');
    }
    for (const marker of [false, 0, '', null]) {
      expect(titled(marker)).toBeUndefined();
    }
  });

  it('ignores a title-shaped reply and an event for a different root', () => {
    const shape = summaryShape();
    shape['io.mindroom.latest_reply'] = shape['io.mindroom.title'];
    shape['io.mindroom.title'] = reply('$wrong', 'Other thread', 3000, true);
    shape['io.mindroom.title'].content['m.relates_to'] = {
      rel_type: 'm.thread',
      event_id: '$other',
    };
    const { room, root } = fixture(shape);
    expect(presentation(room, root).summaryText).toBeUndefined();
    expect(presentation(room, root).latestReplyPreviewText).toBeUndefined();
  });
});

describe('dated cached previews with related files', () => {
  const support = Thread.hasServerSideSupport;
  afterEach(() => {
    Thread.hasServerSideSupport = support;
    vi.restoreAllMocks();
  });

  const setup = async (extended = true) => {
    const key = 'org.example.source_id';
    const text = reply('$description', 'Older description', 2000);
    text.content[key] = 'pair';
    const file = reply('$file', 'notes.txt', 2000);
    Object.assign(file.content, {
      msgtype: 'm.file',
      url: 'mxc://example.org/file',
      [key]: 'pair',
    });
    const cache = {
      eventId: '$newer',
      text: 'Newer ordinary reply',
      ts: 3000,
      senderId: '@writer:example.org',
    };
    const newer = {
      ...reply(cache.eventId, cache.text, cache.ts),
      sender: cache.senderId,
    };
    // The server bundle and loaded page predate the reply held in the overview cache.
    const { room, root, mx } = fixture({
      count: 2,
      current_user_participated: true,
      latest_event: file,
      ...(extended && { 'io.mindroom.latest_reply': file }),
    });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx, 'getRoom').mockReturnValue(room);
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
    vi.spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({
        chunk: [file, text].map((event) => ({ ...event, room_id: roomId })),
        next_batch: 'older',
      })
      .mockResolvedValueOnce({ chunk: [] });
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    room.processThreadRoots([root], true);
    const thread = room.getThread(rootId)!;
    await thread.initialize();
    expect(thread.events.map((event) => event.getId())).toEqual(['$description', '$file']);
    const ingest = (raw: IEvent) =>
      room.addLiveEvents([mx.getEventMapper()({ ...raw, room_id: roomId })], { addToState: false });
    const redactNewer = () =>
      ingest({
        ...reply('$redaction', '', 4000),
        sender: newer.sender,
        type: 'm.room.redaction',
        redacts: newer.event_id,
        content: { redacts: newer.event_id },
      });
    const record = (useRelated = true, cached: ThreadSource = cache) =>
      buildThreadRecord({
        room,
        threadRootId: rootId,
        history: { reply: cached },
        relatedAttachments: useRelated ? { keys: [key] } : undefined,
      });
    return { room, mx, thread, newer, cache, ingest, redactNewer, record };
  };

  it.each([
    { extended: false, encrypted: false },
    { extended: true, encrypted: false },
    { extended: false, encrypted: true },
  ])(
    'keeps the newer dated cache over a folded summary file (extended: $extended, encrypted: $encrypted)',
    async ({ extended, encrypted }) => {
      const { room, thread, record, cache } = await setup(extended);
      if (encrypted) vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const identified = { ...cache, encrypted };
      expect(thread.replyToEvent?.getId()).toBe('$file');
      expect(hasLoadedEveryThreadReply(thread)).toBe(false);
      const expected = {
        replySource: identified,
        latestReplyPreviewText: 'Newer ordinary reply',
        latestReplyTs: 3000,
        lastSenderId: '@writer:example.org',
      };
      expect(record(false, identified).presentation).toMatchObject(expected);
      expect(record(true, identified)).toMatchObject({
        foldedAttachmentReplies: 1,
        presentation: expected,
      });
    }
  );

  it('orders cached replies against a loaded attachment owner independently of edits', async () => {
    const { thread, ingest, record } = await setup();
    const edit = (body: string, ts: number) =>
      ingest({
        ...reply(`$edit-${ts}`, `* ${body}`, ts),
        content: {
          msgtype: 'm.text',
          body: `* ${body}`,
          'm.new_content': { msgtype: 'm.text', body },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$description' },
        },
      });
    await edit('First edit', 3000);
    await edit('Second edit', 4000);
    expect(hasLoadedEveryThreadReply(thread)).toBe(false);
    expect(
      record(true, {
        eventId: '$description',
        ts: 2000,
        edit: { eventId: '$edit-3000', ts: 3000 },
        text: 'First edit',
        senderId: author,
      })
    ).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: { latestReplyPreviewText: 'Second edit', latestReplyTs: 4000 },
    });

    const preview = (source: ThreadSource) => record(true, source).presentation;
    expect(
      preview({ eventId: '$newer', ts: 3000, text: 'Separate reply', senderId: author })
    ).toMatchObject({ latestReplyPreviewText: 'Separate reply', latestReplyTs: 3000 });
    expect(
      preview({
        eventId: '$description',
        ts: 2000,
        edit: { eventId: '$edit-5000', ts: 5000 },
        text: 'Third edit',
        senderId: author,
      })
    ).toMatchObject({ latestReplyPreviewText: 'Third edit', latestReplyTs: 5000 });
  });

  it('ignores a deleted cached reply in partial history without a bundle', async () => {
    const { room, thread, newer, ingest, redactNewer, record } = await setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    await ingest(newer);
    await redactNewer();

    expect(hasLoadedEveryThreadReply(thread)).toBe(false);
    expect(record()).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: { latestReplyPreviewText: 'Older description', latestReplyTs: 2000 },
    });
  });

  it.each([false, true])(
    'does not revive a redacted cached reply from fully loaded history (extended bundle: %s)',
    async (extended) => {
      const { mx, thread, newer, ingest, redactNewer, record } = await setup(extended);
      await ingest(newer);
      await mx.paginateEventTimeline(thread.liveTimeline, { backwards: true });
      await redactNewer();
      expect(hasLoadedEveryThreadReply(thread)).toBe(true);
      expect(record()).toMatchObject({
        foldedAttachmentReplies: 1,
        presentation: { latestReplyPreviewText: 'Older description', latestReplyTs: 2000 },
      });
    }
  );
});

// A redaction of a reply's edit that names an event the client does not hold reaches the copies of
// the reply bundled with its thread's root through the room (eventRevision.ts).
describe('bundled thread previews of a redacted edit', () => {
  const support = Thread.hasServerSideSupport;
  afterEach(() => {
    Thread.hasServerSideSupport = support;
    vi.restoreAllMocks();
  });
  const redactEdit = (room: Room) =>
    room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: '$redaction',
          room_id: roomId,
          sender: author,
          type: 'm.room.redaction',
          origin_server_ts: 5000,
          redacts: '$edit',
          content: { redacts: '$edit' },
        }),
      ],
      { addToState: false }
    );

  it.each([
    ['its title notice', 'title'],
    ['the reply', 'reply'],
  ])(
    'shows the reply as sent once its edit is redacted, with the summary naming %s last',
    async (_, latest) => {
      const shape = summaryShape();
      if (latest === 'reply') shape.latest_event = shape['io.mindroom.latest_reply'];
      const { room, root, mx } = fixture(shape);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      Thread.hasServerSideSupport = FeatureSupport.Stable;
      // The thread as the thread list brings it, unopened.
      room.processThreadRoots([root], false);
      expect(presentation(room, root).latestReplyPreviewText).toBe('Final answer with dates');
      // A copy of the root read from the cache before it stored the redaction.
      const cached = new MatrixEvent(JSON.parse(JSON.stringify(root.event)) as IEvent);

      await redactEdit(room);

      expect(presentation(room, root).latestReplyPreviewText).toBe('Draft answer');
      expect(presentation(room, cached).latestReplyPreviewText).toBe('Draft answer');
    }
  );

  it('shows the reply as sent once its edit, an event the room holds, is redacted', async () => {
    const { room, root, mx } = fixture();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    Thread.hasServerSideSupport = FeatureSupport.None;
    // An open thread: the reply and its edit are events the room holds.
    const { unsigned, ...latestReply } = summaryShape()['io.mindroom.latest_reply'];
    room.createThread(rootId, root, [new MatrixEvent({ ...latestReply, room_id: roomId })], false);
    const edit = unsigned['m.relations']!['m.replace'] as IEvent;
    await room.addLiveEvents([new MatrixEvent({ ...edit, room_id: roomId })], {
      addToState: false,
    });
    expect(presentation(room, root).latestReplyPreviewText).toBe('Final answer with dates');

    await redactEdit(room);

    expect(room.findEventById('$edit')?.isRedacted()).toBe(true);
    expect(presentation(room, root).latestReplyPreviewText).toBe('Draft answer');
  });
});

// A reply's bundle names the edit the server had when the reply was read. A live edit is put on
// the reply at once, and the bundle follows only when the cache writes the reply back, which no
// event tells of: a card built in between showed the older edit's time.
describe('the time of a reply’s newest revision', () => {
  const edit = (id: string, ts: number): IEvent => ({
    ...reply(id, '* Draft', ts),
    content: {
      msgtype: 'm.text',
      body: '* Draft',
      'm.new_content': { msgtype: 'm.text', body: 'Draft' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$streamed' },
    },
  });
  const streamed = (bundled?: IEvent) =>
    new MatrixEvent({
      ...reply('$streamed', 'Thinking', 1000),
      room_id: roomId,
      unsigned: bundled ? { 'm.relations': { 'm.replace': bundled } } : {},
    });

  it('is that of the edit put on the reply when the bundled edit is older', () => {
    const event = streamed(edit('$first', 2000));
    expect(getThreadPreviewRevisionTs(event)).toBe(2000);

    event.makeReplaced(new MatrixEvent({ ...edit('$second', 3000), room_id: roomId }));

    expect(getThreadPreviewRevisionTs(event)).toBe(3000);
  });

  it('is that of the bundled edit when it is the newer one, and the reply’s own without an edit', () => {
    const event = streamed(edit('$second', 3000));
    event.makeReplaced(new MatrixEvent({ ...edit('$first', 2000), room_id: roomId }));

    expect(getThreadPreviewRevisionTs(event)).toBe(3000);
    expect(getThreadPreviewRevisionTs(streamed())).toBe(1000);
  });
});

describe('bundled secret-request previews', () => {
  const agent = '@mindroom_helper:example.org';
  const savedEdit = (ts: number, status: 'pending' | 'saved' = 'saved'): IEvent => ({
    ...reply('$secret-edit', '* 🔑 Secret received.', ts),
    sender: agent,
    content: secretRequestEditContent('$secret', { status }),
  });
  const secretEvent = (status: 'pending' | 'saved', ts: number, editedAt?: number): IEvent => {
    const body = status === 'pending' ? 'API token needed' : '🔑 Secret received.';
    return {
      ...reply('$secret', body, ts),
      sender: agent,
      content: {
        msgtype: 'm.notice',
        body,
        [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload({
          status: editedAt ? 'pending' : status,
        }),
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
      ...(editedAt
        ? { unsigned: { 'm.relations': { 'm.replace': savedEdit(editedAt, status) } } }
        : {}),
    };
  };
  const bundleFixture = (event: IEvent) => {
    const shape = summaryShape();
    shape.latest_event = event;
    shape['io.mindroom.latest_reply'] = event;
    return fixture(shape);
  };

  it('ignores a folded bundled io.mindroom.latest_reply while keeping a pending one', () => {
    const folded = bundleFixture(secretEvent('saved', 3000, 4000));
    expect(getBundledThreadPreviews(folded.room, folded.root).reply).toBeUndefined();
    expect(presentation(folded.room, folded.root).latestReplyPreviewText).toBeUndefined();

    const pending = bundleFixture(secretEvent('pending', 3000));
    expect(presentation(pending.room, pending.root).latestReplyPreviewText).toBe(
      'API token needed'
    );
  });

  it('keeps a server-bundled answer paired with a folded secret, and outgrows older or pending bundles', () => {
    const rawFolded = secretEvent('saved', 5000);
    const newerFolded = new MatrixEvent({ ...rawFolded, room_id: roomId });

    // Server bundled io.mindroom.latest_reply = $reply alongside latest_event = folded $secret.
    const freshShape = summaryShape();
    freshShape.latest_event = rawFolded;
    const fresh = fixture(freshShape);
    expect(presentation(fresh.room, fresh.root, [newerFolded]).latestReplyPreviewText).toBe(
      'Final answer with dates'
    );

    // An older root whose latest_event predates $secret is outgrown once $secret arrives.
    const staleShape = summaryShape();
    staleShape.latest_event = staleShape['io.mindroom.latest_reply'];
    const stale = fixture(staleShape);
    expect(
      presentation(stale.room, stale.root, [newerFolded]).latestReplyPreviewText
    ).toBeUndefined();

    // A pending secret bundle is outgrown once the secret folds via a newer edit.
    const pending = secretEvent('pending', 3000);
    const pendingFixture = bundleFixture(pending);
    const loadedReply = new MatrixEvent({
      ...reply('$reply', 'Final answer with dates', 2000),
      sender: agent,
      room_id: roomId,
    });
    const editedSecret = new MatrixEvent({ ...pending, room_id: roomId });
    editedSecret.makeReplaced(new MatrixEvent({ ...savedEdit(4000), room_id: roomId }));
    expect(
      presentation(pendingFixture.room, pendingFixture.root, [loadedReply, editedSecret])
        .latestReplyPreviewText
    ).toBe('Final answer with dates');
  });

  it('reuses detached bundled MatrixEvents while still reacting to live redaction and encryption', () => {
    const { room, root } = fixture();

    const first = getBundledThreadPreviews(room, root);
    const second = getBundledThreadPreviews(room, root);
    expect(first.title).toBeDefined();
    expect(first.reply).toBeDefined();
    expect(second.title).toBe(first.title);
    expect(second.reply).toBe(first.reply);

    // Redacting the bundled edit invalidates the replaced copy and returns the unedited reply.
    room.redactedBundledEdits.add('$edit');
    const afterEditRedacted = getBundledThreadPreviews(room, root);
    expect(afterEditRedacted.reply).not.toBe(first.reply);
    expect(afterEditRedacted.reply?.getContent().body).toBe('Draft answer');
    expect(afterEditRedacted.title).toBe(first.title);

    // Turning on room encryption suppresses bundled previews immediately.
    room.hasEncryptionStateEvent = () => true;
    expect(getBundledThreadPreviews(room, root)).toEqual({});
  });
});
