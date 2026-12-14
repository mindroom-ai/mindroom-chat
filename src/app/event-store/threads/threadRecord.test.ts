import { readFileSync } from 'node:fs';
import {
  createClient,
  Direction,
  EventStatus,
  EventTimeline,
  MatrixEvent,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildThreadRecord, buildThreadRecordMap, type ThreadHistory } from './threadRecord';
import { threadRecordSearchText } from './threadFreeText';
import {
  resolveCachedOverviewUpdate,
  resolveFetchedRelationOverviewUpdate,
} from '../../threads/overview/threadOverviewCacheHydration';
import { applyThreadOverviewCachedMetadataUpdates } from '../../threads/overview/threadOverviewCacheMetadata';
import * as threadUtils from './threadUtils';
import * as roomThreadList from './roomThreadList';
import { trackPendingThreadEvent } from '../cache/pendingThreadEvents';
import { isQuietThread, QUIET_AFTER_MS } from './threadWorkflow';

afterEach(() => vi.restoreAllMocks());

const makeEvent = ({
  eventId,
  threadRootId,
  sender = '@sender:server',
  body,
  ts = 1000,
}: {
  eventId: string;
  threadRootId?: string;
  sender?: string;
  body?: string;
  ts?: number;
}): MatrixEvent =>
  ({
    getId: () => eventId,
    threadRootId,
    getSender: () => sender,
    getContent: () => (body ? { body, msgtype: 'm.text' } : {}),
    getType: () => 'm.room.message',
    getRelation: () => (threadRootId ? { rel_type: 'm.thread' } : undefined),
    isRelation: (relType: string) => !!threadRootId && relType === 'm.thread',
    getTs: () => ts,
    replacingEvent: () => undefined,
    getUnsigned: () => undefined,
    isRedacted: () => false,
    isRedaction: () => false,
  }) as unknown as MatrixEvent;

const makeRoom = ({
  rootEvent,
  thread,
}: {
  rootEvent?: MatrixEvent;
  thread?: ReturnType<Room['getThread']>;
} = {}): Room =>
  ({
    roomId: '!room:server',
    currentState: { getStateEvents: () => [] },
    getThread: vi.fn(() => thread),
    findEventById: vi.fn(() => rootEvent),
    getUnfilteredTimelineSet: vi.fn(() => ({
      relations: {
        getChildEventsForEvent: () => undefined,
      },
    })),
    getMember: vi.fn(() => undefined),
  }) as unknown as Room;

describe('buildThreadRecord', () => {
  it('does not reintroduce a removed detached edit through the root preview or search', () => {
    const room = makeRoom();
    const root = new MatrixEvent({
      room_id: room.roomId,
      event_id: '$root',
      sender: '@sender:server',
      origin_server_ts: 100,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Original' },
    });
    root.makeReplaced(
      new MatrixEvent({
        ...root.event,
        event_id: '$removed',
        origin_server_ts: 200,
        content: {
          msgtype: 'm.text',
          body: '* Stale',
          'm.new_content': { msgtype: 'm.text', body: 'Stale' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
        },
      })
    );
    const options = { room, threadRootId: '$root', threadRootEvent: root };
    const before = buildThreadRecord(options).presentation.rootSource!;
    expect(before.edit?.eventId).toBe('$removed');
    Object.assign(room, { redactedBundledEdits: new Set(['$removed']) });
    const record = buildThreadRecord({ ...options, history: { root: before } });
    expect(threadRecordSearchText(record)).not.toContain('Stale');
    expect(record.presentation.rootPreviewText).toBe('Original');
    expect(record.presentation.rootSource?.edit).toBeUndefined();
  });

  it('shares one visible-reply snapshot within a build and refreshes it after redaction', () => {
    const root = makeEvent({ eventId: '$root', sender: '@me:server', body: 'Root' });
    const reply = makeEvent({
      eventId: '$reply',
      threadRootId: '$root',
      body: 'Reply',
      ts: 2000,
    });
    const events = [root, reply];
    const room = makeRoom({
      rootEvent: root,
      thread: {
        rootEvent: root,
        events,
        timeline: events,
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({
            getEvents: () => events,
            getNeighbouringTimeline: () => undefined,
          }),
          relations: { getChildEventsForEvent: () => undefined },
        }),
      } as unknown as ReturnType<Room['getThread']>,
    });
    const visibleReplies = vi.spyOn(threadUtils, 'getPreferredVisibleThreadReplyEvents');
    const build = () =>
      buildThreadRecord({
        room,
        threadRootId: '$root',
        currentUserId: '@me:server',
      });
    expect(build()).toMatchObject({
      presentation: { messageCount: 1, latestReplyPreviewText: 'Reply' },
      status: { isUnread: true, hasPendingSend: false, hasFailedSend: false },
    });
    expect(visibleReplies).toHaveBeenCalledTimes(1);

    vi.spyOn(reply, 'isRedacted').mockReturnValue(true);
    expect(build()).toMatchObject({
      presentation: { messageCount: 0, participantIds: ['@me:server'] },
      status: { isUnread: false, hasPendingSend: false, hasFailedSend: false },
    });
    expect(visibleReplies).toHaveBeenCalledTimes(2);
  });

  const makeRootWithServerCount = (count: number): MatrixEvent =>
    ({
      ...makeEvent({ eventId: '$root', body: 'Root' }),
      getUnsigned: () => ({ 'm.relations': { 'm.thread': { count } } }),
    }) as unknown as MatrixEvent;

  const makeSdkThread = (rootEvent: MatrixEvent, events: MatrixEvent[], length: number) =>
    ({
      id: '$root',
      rootEvent,
      events,
      timeline: events,
      length,
      initialEventsFetched: true,
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => ({
          getEvents: () => events,
          getNeighbouringTimeline: () => undefined,
        }),
        relations: { getChildEventsForEvent: () => undefined },
      }),
    }) as unknown as NonNullable<ReturnType<Room['getThread']>>;

  const makeReplies = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      makeEvent({
        eventId: `$reply-${index}`,
        threadRootId: '$root',
        body: `Reply ${index}`,
        ts: 2000 + index,
      })
    );

  it('accounts for loaded send parts without changing raw counts or hiding real replies', () => {
    const root = new MatrixEvent({
      event_id: '$root',
      type: 'm.room.message',
      room_id: '!room:server',
      sender: '@sender:server',
      origin_server_ts: 1000,
      content: {
        msgtype: 'm.file',
        body: 'notes.txt',
        url: 'mxc://server/notes',
        'io.mindroom.submission': {
          id: 'send',
          more: true,
          version: 2,
          index: 0,
          total: 2,
          role: 'attachment',
        },
      },
    });
    const caption = new MatrixEvent({
      event_id: '$caption',
      type: 'm.room.message',
      room_id: '!room:server',
      sender: '@sender:server',
      origin_server_ts: 1500,
      content: {
        msgtype: 'm.text',
        body: 'The notes',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true },
        'io.mindroom.submission': {
          id: 'send',
          more: false,
          version: 2,
          index: 1,
          total: 2,
          role: 'caption',
        },
      },
    });
    const loaded = [root, caption];
    const thread = Object.assign(makeSdkThread(root, loaded, 1), { replyToEvent: caption });
    const room = makeRoom({ rootEvent: root, thread });
    const build = (text?: string, edit?: { eventId: string; ts: number }) =>
      buildThreadRecord({
        room,
        threadRootId: '$root',
        history: {
          reply:
            text || edit
              ? { eventId: '$caption', ts: 1500, text, edit, senderId: caption.getSender() }
              : undefined,
        },
      });
    expect(build()).toMatchObject({
      foldedAttachmentReplies: 1,
      status: { replyCount: 1 },
      presentation: { rootPreviewText: 'The notes', latestReplyPreviewText: undefined },
    });
    expect(build('The notes').presentation.latestReplyPreviewText).toBeUndefined();
    const edit = { eventId: '$change', ts: 2000 };
    const revised = build('Revised caption', edit);
    expect(revised).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: {
        rootPreviewText: 'Revised caption',
        latestReplyPreviewText: undefined,
        captionSource: { edit: { eventId: '$change' } },
      },
    });
    expect(threadRecordSearchText(revised)).not.toContain('The notes');
    expect(build(undefined, edit)).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: { rootPreviewText: 'notes.txt', latestReplyPreviewText: undefined },
    });
    const restored = buildThreadRecord({
      room,
      threadRootId: '$root',
      fallbackParticipantIds: ['@sender:server'],
      evidence: {
        exactReplyCount: 1,
        replyCount: 3,
        preview: {
          reply: {
            event: caption,
            content: caption.getContent(),
            source: { senderId: '@sender:server', eventId: '$caption' },
          },
        },
      },
    });
    expect(restored.presentation).toMatchObject({
      rootPreviewText: 'The notes',
      latestReplyPreviewText: undefined,
      lastSenderId: undefined,
      messageCount: 1,
    });
    expect(restored.presentation.replySource).toBeUndefined();
    loaded.push(...makeReplies(1));
    expect(build()).toMatchObject({
      foldedAttachmentReplies: 1,
      status: { replyCount: 2 },
      presentation: { latestReplyPreviewText: 'Reply 0' },
    });
    loaded.pop();
    // An independent reply can arrive between the root and the final part of the send.
    const independent = new MatrixEvent({
      ...caption.event,
      event_id: '$independent',
      sender: '@other:server',
      origin_server_ts: 1250,
      content: {
        msgtype: 'm.text',
        body: 'Early reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    loaded.splice(1, 0, independent);
    expect(build()).toMatchObject({
      foldedAttachmentReplies: 1,
      status: { replyCount: 2 },
      presentation: { latestReplyPreviewText: 'Early reply' },
    });
    Object.assign(thread, {
      findEventById: (id: string) => loaded.find((e) => e.getId() === id),
    });
    root.setUnsigned({
      'm.relations': {
        'm.thread': {
          count: 2,
          latest_event: caption.event,
          'io.mindroom.latest_reply': caption.event,
        },
      },
    });
    const newer = buildThreadRecord({
      room,
      threadRootId: '$root',
      history: { reply: { eventId: '$newer', text: 'Newer cached reply', ts: 3000 } },
    });
    expect(newer.presentation).toMatchObject({
      rootPreviewText: 'The notes',
      latestReplyPreviewText: 'Newer cached reply',
    });
    loaded.splice(2, 1);
    expect(build().foldedAttachmentReplies).toBeUndefined();
  });

  const relatedSend = () => {
    const key = 'org.example.source_id';
    const root = makeRootWithServerCount(5);
    const reply = (id: string, content: Record<string, unknown>) =>
      new MatrixEvent({
        event_id: id,
        origin_server_ts: 2000,
        sender: '@sender:server',
        room_id: '!room:server',
        type: 'm.room.message',
        content: {
          ...content,
          [key]: 'pair',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      });
    const text = reply('$description', { msgtype: 'm.text', body: 'My reply' });
    const first = reply('$first', { msgtype: 'm.file', body: 'First', url: 'mxc://server/first' });
    const tail = reply('$tail', { msgtype: 'm.file', body: 'Last', url: 'mxc://server/last' });
    const replies = [first, text, tail];
    const thread = Object.assign(makeSdkThread(root, replies, 5), { replyToEvent: tail });
    const room = makeRoom({ rootEvent: root, thread });
    vi.mocked(room.getThread).mockImplementation((id) => (id === '$root' ? thread : null));
    const options = {
      room,
      threadRootId: '$root',
      relatedAttachments: { keys: [key] },
      fallbackReplyCount: 5,
    };
    const retainedOptions = {
      ...options,
      room: makeRoom({ rootEvent: root }),
      threadRootIds: ['$root'],
      retainedAttachmentReplies: replies,
      fallbackReplyCountMap: new Map([['$root', 5]]),
    };
    const editedOwner = (body: string, ts: number) => {
      const event = new MatrixEvent({ ...text.event });
      event.makeReplaced(
        new MatrixEvent({
          ...text.event,
          event_id: `$edit-${ts}`,
          origin_server_ts: ts,
          content: {
            msgtype: 'm.text',
            body: `* ${body}`,
            'm.new_content': { msgtype: 'm.text', body, [key]: 'pair' },
            'm.relates_to': { rel_type: 'm.replace', event_id: '$description' },
          },
        })
      );
      return event;
    };
    const retainedText = editedOwner('Edited reply', 4000);
    const ownerPreview = {
      latestReplyPreviewText: 'Edited reply',
      latestReplyTs: 4000,
      replySource: { eventId: '$description', ts: 2000, edit: { eventId: '$edit-4000' } },
    };
    return {
      room,
      thread,
      options,
      retainedOptions,
      text,
      first,
      tail,
      retainedText,
      editedOwner,
      ownerPreview,
    };
  };

  it('counts a text-anchored reply once unless a member owns a row, and updates the preview', () => {
    const { room, thread, options, retainedOptions } = relatedSend();
    for (const record of [
      buildThreadRecord(options),
      buildThreadRecordMap(retainedOptions).get('$root'),
    ]) {
      expect(record).toMatchObject({
        foldedAttachmentReplies: 2,
        status: { replyCount: 5 },
        presentation: { latestReplyPreviewText: 'My reply', messageCount: 5 },
        cache: { expectedReplyCount: 5 },
      });
    }
    expect(thread.length).toBe(5);
    expect(
      buildThreadRecord({ ...options, relatedAttachments: undefined }).foldedAttachmentReplies
    ).toBeUndefined();

    const sdkRoom = new Room(
      room.roomId,
      createClient({ baseUrl: 'https://example.org' }),
      '@me:server'
    );
    vi.mocked(room.getUnfilteredTimelineSet).mockReturnValue(sdkRoom.getUnfilteredTimelineSet());
    const reaction = new MatrixEvent({
      event_id: '$reaction',
      type: 'm.reaction',
      room_id: room.roomId,
      sender: '@me:server',
      content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$tail', key: '👍' } },
    });
    sdkRoom.relations.aggregateChildEvent(reaction);
    const partial = buildThreadRecord(options);
    expect(partial).toMatchObject({
      foldedAttachmentReplies: 1,
      status: { replyCount: 5 },
      presentation: { latestReplyPreviewText: 'Last', messageCount: 5 },
      cache: { expectedReplyCount: 5 },
    });
    reaction.makeRedacted(new MatrixEvent({ type: 'm.room.redaction' }), sdkRoom);
    expect(buildThreadRecord(options)).toMatchObject({
      foldedAttachmentReplies: 2,
      presentation: { latestReplyPreviewText: 'My reply', messageCount: 5 },
    });
  });

  it('resolves a Classic-only owner against edits retained in room relations', () => {
    const { retainedOptions, text, retainedText, ownerPreview } = relatedSend();
    const room = new Room(
      retainedOptions.room.roomId,
      createClient({ baseUrl: 'https://example.org' }),
      '@me:server'
    );
    room.relations.aggregateChildEvent(retainedText.replacingEvent()!);
    const record = buildThreadRecordMap({ ...retainedOptions, room }).get('$root');
    expect(record).toMatchObject({ foldedAttachmentReplies: 2, presentation: ownerPreview });
    expect(text.replacingEvent()).toBeFalsy();
  });

  it('applies a clear or a removal before projecting the owner of a bundled file', () => {
    const { options, text, first, tail, retainedText, ownerPreview } = relatedSend();
    // The live segment can still carry the unedited owner and a bundled file.
    const both = { ...options, retainedAttachmentReplies: [first, retainedText, tail] };
    expect(buildThreadRecord(both).presentation).toMatchObject(ownerPreview);
    const clear = { eventId: '$clear', ts: 5000 };
    const cleared = buildThreadRecord({
      ...both,
      history: {
        reply: {
          eventId: '$description',
          senderId: text.getSender(),
          ts: 2000,
          edit: clear,
        },
      },
    });
    expect(cleared).toMatchObject({
      foldedAttachmentReplies: 2,
      presentation: {
        replySource: { eventId: '$description', ts: 2000, edit: clear },
        latestReplyPreviewText: undefined,
      },
    });
    expect(threadRecordSearchText(cleared)).not.toMatch(/My reply|Edited reply|First|Last/);
    expect(
      buildThreadRecord({ ...both, history: { removed: ['$edit-4000'] } }).presentation
    ).toMatchObject({
      latestReplyPreviewText: 'My reply',
      replySource: { eventId: '$description' },
    });
    const removed = buildThreadRecord({ ...both, history: { removed: ['$description'] } });
    expect(removed.foldedAttachmentReplies).toBeUndefined();
    expect(removed.presentation.latestReplyPreviewText).toBe('Last');
    expect(text.replacingEvent()).toBeFalsy();
  });

  it('compares fetched and cached replies to the retained owner by ID and activity', () => {
    const { room, retainedOptions, text, first, tail, retainedText, editedOwner, ownerPreview } =
      relatedSend();
    const withCachedReplies = (historyMap: ReadonlyMap<string, ThreadHistory>) =>
      buildThreadRecordMap({
        ...retainedOptions,
        retainedAttachmentReplies: [first, retainedText, tail],
        historyMap,
      }).get('$root');
    const cacheRoom = new Room(
      room.roomId,
      createClient({ baseUrl: 'https://example.org' }),
      '@viewer:example.org'
    );
    const fromCache = (event: MatrixEvent, source: 'fetched' | 'disk') => {
      const options = {
        rootId: '$root',
        room: cacheRoom,
      };
      const edit = event.replacingEvent();
      const update =
        source === 'fetched'
          ? resolveFetchedRelationOverviewUpdate({ ...options, events: [event] })
          : resolveCachedOverviewUpdate({
              ...options,
              mapper: (raw) => new MatrixEvent(raw),
              cachedPage: {
                events: (edit ? [event, edit] : [event]).map((entry) => ({
                  ...entry.event,
                  event_id: entry.getId()!,
                  origin_server_ts: entry.getTs(),
                })),
                hasMoreBefore: false,
              },
            });
      return withCachedReplies(
        applyThreadOverviewCachedMetadataUpdates(cacheRoom, new Map(), update ? [update] : [])
      );
    };
    const sameSenderReply = new MatrixEvent({
      ...text.event,
      event_id: '$same-sender',
      origin_server_ts: 3000,
      content: { ...text.getContent(), body: 'Newer reply from the same sender' },
    });
    const read = (event: MatrixEvent) => {
      const fromFetched = fromCache(event, 'fetched')?.presentation;
      const fromDisk = fromCache(event, 'disk')?.presentation;
      expect(fromDisk).toEqual(fromFetched);
      return fromFetched;
    };
    expect(read(tail)).toMatchObject(ownerPreview);
    expect(read(editedOwner('First edit', 3000))).toMatchObject(ownerPreview);
    expect(read(sameSenderReply)).toMatchObject({
      latestReplyPreviewText: 'Newer reply from the same sender',
      latestReplyTs: 3000,
    });
    expect(
      withCachedReplies(
        new Map([
          [
            '$root',
            {
              reply: {
                eventId: '$newer',
                text: 'Newer ordinary reply',
                ts: 3000,
                senderId: '@replier:example.org',
              },
            },
          ],
        ])
      )
    ).toMatchObject({
      foldedAttachmentReplies: 2,
      status: { replyCount: 5 },
      presentation: {
        messageCount: 5,
        latestReplyPreviewText: 'Newer ordinary reply',
        latestReplyTs: 3000,
        lastSenderId: '@replier:example.org',
      },
    });
  });

  it('keeps the later native file as the reply preview with no plugin enabled', () => {
    const root = makeRootWithServerCount(2);
    const replies = [0, 1].map(
      (index) =>
        new MatrixEvent({
          event_id: `$file${index}`,
          sender: '@sender:server',
          room_id: '!room:server',
          type: 'm.room.message',
          origin_server_ts: 2000 + index,
          content: {
            msgtype: 'm.file',
            body: `File ${index}`,
            url: `mxc://server/file${index}`,
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
            'io.mindroom.submission': {
              id: 'send',
              more: index === 0,
              version: 2,
              index,
              total: 2,
              role: 'attachment',
            },
          },
        })
    );
    const room = makeRoom({ rootEvent: root, thread: makeSdkThread(root, replies, 2) });
    expect(buildThreadRecord({ room, threadRootId: '$root' })).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: { latestReplyPreviewText: 'File 1', messageCount: 2 },
    });
  });

  it('folds a pair in an older linked SDK segment without shrinking raw reply counts', () => {
    const key = 'org.example.source_id';
    const reply = (id: string, ts: number, content: Record<string, unknown>) =>
      new MatrixEvent({
        event_id: id,
        room_id: '!room:server',
        sender: '@sender:server',
        type: 'm.room.message',
        origin_server_ts: ts,
        content: { ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
      });
    const root = makeRootWithServerCount(3);
    const text = reply('$text', 2000, { body: 'Older text', msgtype: 'm.text', [key]: 'pair' });
    const file = reply('$file', 2000, {
      body: 'Older file',
      msgtype: 'm.file',
      url: 'mxc://server/file',
      [key]: 'pair',
    });
    const recent = reply('$recent', 3000, { body: 'Newer reply', msgtype: 'm.text' });
    const thread = makeSdkThread(root, [recent], 3);
    const room = makeRoom({ rootEvent: root, thread });
    vi.mocked(room.getThread).mockImplementation((id) => (id === '$root' ? thread : null));
    const timelineSet = new Room(
      room.roomId,
      createClient({ baseUrl: 'https://example.org' }),
      '@me:server'
    ).getUnfilteredTimelineSet();
    const older = new EventTimeline(timelineSet);
    older.getEvents().push(text, file, new MatrixEvent(file.event));
    const live = timelineSet.getLiveTimeline();
    live.getEvents().push(recent);
    live.setNeighbouringTimeline(older, Direction.Backward);
    older.setNeighbouringTimeline(live, Direction.Forward);
    vi.spyOn(thread, 'getUnfilteredTimelineSet').mockReturnValue(timelineSet);

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      relatedAttachments: { keys: [key] },
    });
    expect(record).toMatchObject({
      foldedAttachmentReplies: 1,
      status: { replyCount: 3 },
      cache: { expectedReplyCount: 3 },
      presentation: { messageCount: 3, latestReplyPreviewText: 'Newer reply' },
    });
    expect(thread.length).toBe(3);
  });

  it("shows a partly loaded thread's total count on the card and the badge", () => {
    const rootEvent = makeRootWithServerCount(24);
    const room = makeRoom({
      rootEvent,
      thread: makeSdkThread(rootEvent, makeReplies(13), 24),
    });

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      history: { messageCount: 13 },
    });

    expect(record.presentation.messageCount).toBe(24);
    expect(record.status.replyCount).toBe(24);
  });

  it("does not let a cached count hide the root's server count before the SDK has the thread", () => {
    const rootEvent = makeRootWithServerCount(24);
    const room = makeRoom({ rootEvent });

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      threadRootEvent: rootEvent,
      history: { messageCount: 13 },
    });

    expect(record.presentation.messageCount).toBe(24);
    expect(record.status.replyCount).toBe(24);
  });

  it('gives the badge the same count as the card when only fallback counts are known', () => {
    const rootEvent = makeEvent({ eventId: '$root', body: 'Root' });
    const room = makeRoom({ rootEvent });

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      threadRootEvent: rootEvent,
      fallbackReplyCount: 1,
      history: { messageCount: 13 },
    });

    expect(record.presentation.messageCount).toBe(13);
    expect(record.status.replyCount).toBe(13);
  });

  it('counts a fully loaded thread exactly on the card and the badge after a redaction', () => {
    // The SDK drops a redacted reply from the thread and its count; the root's bundle and the cache still count it.
    const rootEvent = makeRootWithServerCount(2);
    const room = makeRoom({
      rootEvent,
      thread: makeSdkThread(rootEvent, [rootEvent, ...makeReplies(1)], 1),
    });

    const record = buildThreadRecord({ room, threadRootId: '$root', history: { messageCount: 2 } });

    expect(record.presentation.messageCount).toBe(1);
    expect(record.status.replyCount).toBe(1);
  });

  it("takes a listed room's server count over the cache and older roots after a redaction", () => {
    // The reader never loaded the redacted reply: the listing counts 11, the cache and an older
    // copy of the root still count 12.
    vi.spyOn(roomThreadList, 'roomThreadListIsListed').mockReturnValue(true);
    const rootEvent = makeRootWithServerCount(12);
    const thread = {
      ...makeSdkThread(makeRootWithServerCount(11), makeReplies(3), 11),
      initialEventsFetched: false,
    } as ReturnType<Room['getThread']>;
    const options = {
      room: makeRoom({ rootEvent, thread }),
      threadRootId: '$root',
      threadRootEvent: rootEvent,
      fallbackReplyCount: 12,
      history: { messageCount: 12 },
    };

    const record = buildThreadRecord(options);
    expect(record.presentation.messageCount).toBe(11);
    expect(record.status.replyCount).toBe(11);

    // While the room's list is still loading, the larger count stands.
    vi.mocked(roomThreadList.roomThreadListIsListed).mockReturnValue(false);
    const loading = buildThreadRecord(options);
    expect(loading.presentation.messageCount).toBe(12);
    expect(loading.status.replyCount).toBe(12);
  });

  it('does not depend on legacy overview metadata compatibility inputs', () => {
    const source = readFileSync(new URL('./threadRecord.ts', import.meta.url), 'utf8');
    const legacyTypeName = ['Thread', 'Overview', 'Metadata'].join('');
    const legacyMapName = ['metadata', 'Map'].join('');
    const legacyOptionName = ['metadata', '?:'].join('');

    expect(source).not.toContain(legacyTypeName);
    expect(source).not.toContain(legacyMapName);
    expect(source).not.toContain(legacyOptionName);
  });

  it('merges canonical presentation and status data before surfaces render it', () => {
    const rootEvent = makeEvent({
      eventId: '$root',
      sender: '@me:server',
      body: 'Root body',
      ts: 1000,
    });
    const firstReply = makeEvent({
      eventId: '$reply-a',
      threadRootId: '$root',
      sender: '@agent-a:server',
      body: 'First reply',
      ts: 2000,
    });
    const latestReply = makeEvent({
      eventId: '$reply-b',
      threadRootId: '$root',
      sender: '@agent-b:server',
      body: 'Latest reply',
      ts: 3000,
    });
    const room = makeRoom({
      rootEvent,
      thread: {
        id: '$root',
        rootEvent,
        events: [firstReply, latestReply],
        timeline: [firstReply, latestReply],
        length: 99,
        lastReply: () => latestReply,
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({
            getEvents: () => [rootEvent, firstReply, latestReply],
            getNeighbouringTimeline: () => undefined,
          }),
          relations: {
            getChildEventsForEvent: () => undefined,
          },
        }),
      } as unknown as ReturnType<Room['getThread']>,
    });

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      summaryInfo: {
        summaryText: 'Live AI summary',
        messageCount: 8,
        generatedTs: 2000,
      },
      history: {
        root: {
          eventId: '$root',
          edit: { eventId: '$edit', ts: 2000 },
          text: 'Cached root preview',
        },
        reply: { eventId: '$old', text: 'stale cached reply', ts: 100 },
        messageCount: 4,
      },
      scheduledStatus: {
        scheduledTaskCount: 1,
        cronDescription: 'At 09:00',
      },
      currentUserId: '@me:server',
      threadResolution: {
        isResolved: true,
        tags: {
          resolved: {
            set_by: '  @resolver:server  ',
            set_at: '2026-08-27T12:00:00.000Z',
          },
          followup: {
            set_by: '@triage:server',
            set_at: '2026-08-27T11:00:00.000Z',
          },
        },
      },
      fallbackParticipantIds: ['@fallback:server'],
      absoluteIndex: 11,
    });

    expect(record).toMatchObject({
      roomId: '!room:server',
      threadRootId: '$root',
      rootEventId: '$root',
      absoluteIndex: 11,
      presentation: {
        summaryText: 'Live AI summary',
        rootPreviewText: 'Cached root preview',
        latestReplyPreviewText: 'Latest reply',
        lastSenderId: '@agent-b:server',
        messageCount: 99,
        // Known repliers before the root's sender, newest first.
        participantIds: ['@agent-b:server', '@agent-a:server', '@fallback:server'],
      },
      status: {
        isResolved: true,
        resolvedByUserId: '@resolver:server',
        isUnread: true,
        scheduledTaskCount: 1,
        cronDescription: 'At 09:00',
        tags: ['followup'],
      },
      cache: {
        eventCount: 2,
        oldestTs: 2000,
        newestTs: 3000,
        relationSnapshotComplete: false,
        tailLoaded: false,
        expectedReplyCount: 99,
      },
    });
  });

  it('uses the thread-scoped receipt to clear unread status when the room read marker is older', () => {
    const rootEvent = makeEvent({
      eventId: '$root',
      sender: '@me:server',
      body: 'Root body',
      ts: 1000,
    });
    const latestReply = makeEvent({
      eventId: '$reply',
      threadRootId: '$root',
      sender: '@agent:server',
      body: 'Reply body',
      ts: 3000,
    });
    const room = makeRoom({
      rootEvent,
      thread: {
        id: '$root',
        rootEvent,
        events: [latestReply],
        timeline: [latestReply],
        length: 1,
        lastReply: () => latestReply,
        getEventReadUpTo: vi.fn(() => latestReply.getId()),
        getLastUnthreadedReceiptFor: vi.fn(() => undefined),
        getReadReceiptForUserId: vi.fn(() => null),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({
            getEvents: () => [rootEvent, latestReply],
            getNeighbouringTimeline: () => undefined,
          }),
          relations: {
            getChildEventsForEvent: () => undefined,
          },
        }),
      } as unknown as ReturnType<Room['getThread']>,
    });

    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      threadRootEvent: rootEvent,
      currentUserId: '@me:server',
    });

    expect(record.status.isUnread).toBe(false);
  });

  it('builds a per-room record map from direct source maps', () => {
    const rootEvent = makeEvent({
      eventId: '$root',
      sender: '@me:server',
      body: 'Root body',
      ts: 1000,
    });
    const reply = makeEvent({
      eventId: '$reply',
      threadRootId: '$root',
      sender: '@agent:server',
      body: 'Reply body',
      ts: 2000,
    });
    const room = makeRoom({
      rootEvent,
      thread: {
        id: '$root',
        rootEvent,
        events: [reply],
        timeline: [reply],
        length: 1,
        lastReply: () => reply,
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({
            getEvents: () => [rootEvent, reply],
            getNeighbouringTimeline: () => undefined,
          }),
          relations: {
            getChildEventsForEvent: () => undefined,
          },
        }),
      } as unknown as ReturnType<Room['getThread']>,
    });

    const records = buildThreadRecordMap({
      room,
      threadRootIds: ['$root'],
      summaryMap: new Map([
        [
          '$root',
          {
            summaryText: 'Cached summary',
            messageCount: 2,
            generatedTs: 2000,
          },
        ],
      ]),
      fallbackReplyCountMap: new Map([['$root', 1]]),
      historyMap: new Map([
        ['$root', { root: { eventId: '$root', text: 'Cached root' }, messageCount: 1 }],
      ]),
      fallbackParticipantMap: new Map([['$root', ['@fallback:server']]]),
      threadResolutionMap: new Map([
        [
          '$root',
          {
            isResolved: true,
            tags: {
              resolved: {},
              canonical: {},
            },
          },
        ],
      ]),
      absoluteIndexMap: new Map([['$root', 42]]),
    });

    expect(records.get('$root')).toMatchObject({
      threadRootId: '$root',
      absoluteIndex: 42,
      presentation: {
        summaryText: 'Cached summary',
        latestReplyPreviewText: 'Reply body',
        replyParticipantIds: ['@agent:server'],
      },
      status: {
        replyCount: 1,
        isResolved: true,
        tags: ['canonical'],
      },
      cache: {
        eventCount: 1,
        oldestTs: 2000,
        newestTs: 2000,
        relationSnapshotComplete: false,
        tailLoaded: false,
        expectedReplyCount: 1,
      },
    });
  });

  it('builds a per-room record map directly from overview history', () => {
    const rootEvent = makeEvent({
      eventId: '$root',
      sender: '@me:server',
      body: 'Root body',
      ts: 1000,
    });
    const room = makeRoom({ rootEvent });

    const records = buildThreadRecordMap({
      room,
      threadRootIds: ['$root'],
      threadRootEventMap: new Map([['$root', rootEvent]]),
      historyMap: new Map([
        [
          '$root',
          {
            root: {
              eventId: '$root',
              edit: { eventId: '$edit', ts: 2000 },
              text: 'Cached root preview',
            },
            reply: {
              eventId: '$reply',
              senderId: '@cached:server',
              ts: 9000,
              text: 'Cached latest reply',
            },
            messageCount: 3,
            activity: 9000,
            coverage: {
              eventCount: 3,
              oldestTs: 1000,
              newestTs: 9000,
              backwardToken: null,
              relationSnapshotComplete: true,
              tailLoaded: true,
              expectedReplyCount: 3,
            },
          },
        ],
      ]),
      threadResolutionMap: new Map([
        [
          '$root',
          {
            isResolved: true,
            tags: {
              resolved: {},
              direct: {},
            },
          },
        ],
      ]),
      scheduledStatusMap: new Map([['$root', { scheduledTaskCount: 2 }]]),
      absoluteIndexMap: new Map([['$root', 5]]),
    });

    expect(records.get('$root')).toMatchObject({
      threadRootId: '$root',
      absoluteIndex: 5,
      presentation: {
        rootPreviewText: 'Cached root preview',
        latestReplyPreviewText: 'Cached latest reply',
        lastSenderId: '@cached:server',
        messageCount: 3,
      },
      status: {
        replyCount: 3,
        isResolved: true,
        scheduledTaskCount: 2,
        lastActivityTs: 9000,
        tags: ['direct'],
      },
      cache: {
        eventCount: 3,
        oldestTs: 1000,
        newestTs: 9000,
        backwardToken: null,
        relationSnapshotComplete: true,
        tailLoaded: true,
        expectedReplyCount: 3,
      },
    });
  });

  it('carries snoozedUntilTs and snoozedAtTs from the tag, without listing it as a tag', () => {
    const room = {
      roomId: '!room:server',
      currentState: { getStateEvents: () => [] },
      name: 'Room',
      getThread: () => null,
      findEventById: () => undefined,
    } as unknown as Room;
    const record = buildThreadRecord({
      room,
      threadRootId: '$root',
      threadResolution: {
        isResolved: false,
        tags: {
          snoozed: {
            set_by: '@bas:server',
            set_at: '2026-11-13T10:00:00Z',
            data: { until: '2026-11-14T08:00:00Z' },
          },
        },
      },
    });
    expect(record.status.snoozedUntilTs).toBe(Date.UTC(2026, 10, 14, 8));
    expect(record.status.snoozedAtTs).toBe(Date.UTC(2026, 10, 13, 10));
    expect(record.status.tags).toEqual([]);
  });

  it('tracks retained pending and failed local-echo replies outside thread.events and keeps old threads out of Quiet', () => {
    const rootEvent = makeEvent({
      eventId: '$root',
      sender: '@me:server',
      body: 'Root body',
      ts: 1000,
    });
    const oldReply = makeEvent({
      eventId: '$old-reply',
      threadRootId: '$root',
      sender: '@me:server',
      body: 'Old reply',
      ts: 2000,
    });
    const threadEvents = [oldReply];
    const room = makeRoom({
      rootEvent,
      thread: {
        id: '$root',
        rootEvent,
        events: threadEvents,
        timeline: threadEvents,
        length: 1,
        lastReply: () => oldReply,
        getEventReadUpTo: vi.fn(() => oldReply.getId()),
        getLastUnthreadedReceiptFor: vi.fn(() => undefined),
        getReadReceiptForUserId: vi.fn(() => null),
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({
            getEvents: () => [rootEvent, oldReply],
            getNeighbouringTimeline: () => undefined,
          }),
          relations: {
            getChildEventsForEvent: () => undefined,
          },
        }),
      } as unknown as ReturnType<Room['getThread']>,
    });

    const now = 2000 + QUIET_AFTER_MS + 1000;
    const build = () =>
      buildThreadRecord({
        room,
        threadRootId: '$root',
        threadRootEvent: rootEvent,
        currentUserId: '@me:server',
      });
    const quietAtNow = (record: ReturnType<typeof build>) =>
      isQuietThread({ ...record.status, signals: { newCount: 0 } }, now);

    // An unrelated pending reply in the same room must not affect this thread.
    const unrelatedReply = new MatrixEvent({
      type: 'm.room.message',
      room_id: '!room:server',
      event_id: '~other-reply',
      sender: '@me:server',
      origin_server_ts: now,
      content: {
        msgtype: 'm.text',
        body: 'Other thread reply',
        'm.relates_to': {
          rel_type: RelationType.Thread,
          event_id: '$other-root',
        },
      },
    });
    unrelatedReply.setStatus(EventStatus.NOT_SENT);
    trackPendingThreadEvent(unrelatedReply, room);

    const baseline = build();
    expect(baseline.status.isUnread).toBe(false);
    expect(baseline.status.lastActivityTs).toBe(2000);
    expect(baseline.status.hasPendingSend).toBe(false);
    expect(baseline.status.hasFailedSend).toBe(false);
    expect(quietAtNow(baseline)).toBe(true);

    // Chronological SDK rooms keep unsent/failed thread replies outside thread.events/timeline.
    const localEchoReply = new MatrixEvent({
      type: 'm.room.message',
      room_id: '!room:server',
      event_id: '~local-reply',
      sender: '@me:server',
      origin_server_ts: now,
      content: {
        msgtype: 'm.text',
        body: 'Offline reply',
        'm.relates_to': {
          rel_type: RelationType.Thread,
          event_id: '$root',
        },
      },
    });
    expect(threadEvents).not.toContain(localEchoReply);

    localEchoReply.setStatus(EventStatus.SENDING);
    trackPendingThreadEvent(localEchoReply, room);
    const sendingRecord = build();
    expect(sendingRecord.status.hasPendingSend).toBe(true);
    expect(sendingRecord.status.hasFailedSend).toBe(false);
    expect(quietAtNow(sendingRecord)).toBe(false);

    localEchoReply.setStatus(EventStatus.NOT_SENT);
    trackPendingThreadEvent(localEchoReply, room);
    const failedRecord = build();
    expect(failedRecord.status.hasPendingSend).toBe(false);
    expect(failedRecord.status.hasFailedSend).toBe(true);
    expect(quietAtNow(failedRecord)).toBe(false);

    // EventStatus.SENT is still an unconfirmed local echo waiting for remote echo.
    localEchoReply.setStatus(EventStatus.SENT);
    trackPendingThreadEvent(localEchoReply, room);
    const sentUnconfirmedRecord = build();
    expect(sentUnconfirmedRecord.status.hasPendingSend).toBe(true);
    expect(sentUnconfirmedRecord.status.hasFailedSend).toBe(false);
    expect(quietAtNow(sentUnconfirmedRecord)).toBe(false);

    // Once confirmed/cleared (status null), both flags clear and Quiet resumes.
    localEchoReply.setStatus(null);
    trackPendingThreadEvent(localEchoReply, room);
    const confirmedRecord = build();
    expect(confirmedRecord.status.hasPendingSend).toBe(false);
    expect(confirmedRecord.status.hasFailedSend).toBe(false);
    expect(quietAtNow(confirmedRecord)).toBe(true);
  });
});
