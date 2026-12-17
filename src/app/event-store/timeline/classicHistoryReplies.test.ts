import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { Direction, MatrixClient, MatrixEvent, Room, type IRoomEvent } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  INTERACTIVE_ANSWER_EVENT,
  readLiveQuestion,
  readRoomQuestionAnswer,
} from '../../matrix/protocol/interactiveQuestion';
import { trustAgentsOfViewer } from '../../matrix/protocol/untrustedContent';
import { getEditedEvent } from '../../matrix/room';
import { createSessionId } from '../../matrix/session/sessions';
import { keepCachedHistoryReplies } from '../cache/cachedHistoryReplies';
import { loadLatestCachedRoomEvents, resetCacheStoreForTesting } from '../cache/db';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import { createEnginePersistFacade } from '../engine/enginePersistFacade';
import { prependCachedRoomTimeline } from '../sdk/roomTimelineSdk';
import {
  getHistoryReplies,
  getShownHistoryReplies,
  takePageHistoryEvents,
} from './classicHistoryReplies';
import { paginateRoomHistory } from '../sdk/roomHistoryPageSdk';

const ROOM_ID = '!room:example.org';

class ThreadEnabledClient extends MatrixClient {
  constructor() {
    super({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    // startClient normally stores this option after server discovery and starts sync.
    this.clientOpts = { threadSupport: true };
  }
}

const raw = (id: string, ts: number, content: Record<string, unknown> = {}): IRoomEvent => ({
  event_id: id,
  room_id: ROOM_ID,
  sender: '@agent:example.org',
  type: 'm.room.message',
  origin_server_ts: ts,
  content: { msgtype: 'm.text', body: id, ...content },
});

const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
const reactionTo = (eventId: string): IRoomEvent => ({
  ...raw('$reaction', 5),
  type: 'm.reaction',
  content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: '+1' } },
});
const editOf = (eventId: string) => ({
  'm.new_content': { msgtype: 'm.text', body: 'edited' },
  'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
});

/** A room whose server answers each history page with `chunk`, newest first. */
const setup = (chunk: IRoomEvent[]) => {
  const mx = new ThreadEnabledClient();
  const room = new Room(ROOM_ID, mx, '@alice:example.org', { timelineSupport: true });
  const edge = room.getLiveTimeline();
  edge.setPaginationToken('older', Direction.Backward);
  const request = vi
    .spyOn(mx, 'createMessagesRequest')
    .mockImplementation(async () => ({ chunk, start: 'older', end: 'oldest' }));
  return { mx, room, edge, request };
};

const FILTERS = {
  ignoredUsersSet: new Set<string>(),
  showHiddenEvents: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
};

describe('paginateRoomHistory', () => {
  it('keeps the thread replies of a room page, which the SDK drops, with their edits', async () => {
    const { mx, room, edge, request } = setup([
      raw('$edit', 4, editOf('$reply')),
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$note', 1),
    ]);

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(true);

    expect(request).toHaveBeenCalledWith(ROOM_ID, 'older', 50, Direction.Backward, undefined);
    expect(edge.getEvents().map((event) => event.getId())).toEqual(['$note', '$root']);
    expect(edge.getPaginationToken(Direction.Backward)).toBe('oldest');
    const replies = getHistoryReplies([edge]);
    expect(replies.map((event) => event.getId())).toEqual(['$reply']);
    const [reply] = replies as [MatrixEvent];
    expect(getEditedEvent('$reply', reply, room.getUnfilteredTimelineSet())?.getId()).toBe('$edit');

    // The same reply again (a page asked twice) is kept once.
    edge.setPaginationToken('older', Direction.Backward);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    expect(getHistoryReplies([edge])).toHaveLength(1);
  });

  it.each(['oldest', undefined])(
    'keeps only the part of a backward Classic page before the live barrier (end: %s)',
    async (end) => {
      const { mx, room, edge: live, request } = setup([]);
      const timelineSet = room.getUnfilteredTimelineSet();
      timelineSet.addLiveEvent(new MatrixEvent(raw('$barrier', 3)), { addToState: false });
      const edge = timelineSet.addTimeline();
      edge.setPaginationToken('older', Direction.Backward);
      request.mockResolvedValue({
        chunk: [
          raw('$keptReply', 5, inThread),
          raw('$kept', 4),
          raw('$barrier', 3),
          raw('$discardedReply', 2, inThread),
          raw('$discarded', 1),
        ],
        start: 'older',
        end,
      });

      await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

      expect(edge.getEvents().map((event) => event.getId())).toEqual(['$kept']);
      expect(live.getEvents().map((event) => event.getId())).toEqual(['$barrier']);
      expect(getHistoryReplies([edge]).map((event) => event.getId())).toEqual(['$keptReply']);
      expect(takePageHistoryEvents(edge).map((event) => event.getId())).toEqual(['$keptReply']);
      expect(edge.getBackwardPaginationTokenForCache()).toBeUndefined();
    }
  );

  it('does not cache a null backward cursor on a detached segment joined before the live barrier', async () => {
    const barrier = raw('$barrier', 2);
    const overlap = raw('$overlap', 4);
    const {
      mx,
      room,
      edge: live,
    } = setup([raw('$bridge', 5), overlap, raw('$kept', 3), barrier, raw('$discarded', 1)]);
    const timelineSet = room.getUnfilteredTimelineSet();
    timelineSet.addLiveEvent(new MatrixEvent(barrier), { addToState: false });
    const older = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline(
      [new MatrixEvent(overlap)],
      true,
      false,
      older,
      'before_overlap'
    );
    const edge = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline(
      [new MatrixEvent(raw('$target', 6))],
      true,
      false,
      edge,
      'older'
    );

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

    expect(edge.getNeighbouringTimeline(Direction.Backward)).toBe(older);
    expect(older.getNeighbouringTimeline(Direction.Backward)).toBeNull();
    expect(older.getEvents().map((event) => event.getId())).toEqual(['$kept', '$overlap']);
    expect(older.getPaginationToken(Direction.Backward)).toBeNull();
    expect(older.getBackwardPaginationTokenForCache()).toBeUndefined();
    expect(live.getEvents().map((event) => event.getId())).toEqual(['$barrier']);
  });

  it('refuses to paginate forward from the live timeline in Classic', async () => {
    const { mx, room, edge, request } = setup([raw('$msg1', 1), raw('$reply', 2, inThread)]);
    edge.setPaginationToken('newer', Direction.Forward);

    await expect(paginateRoomHistory(mx, room, edge, false, 50, true)).resolves.toBe(false);

    expect(request).not.toHaveBeenCalled();
    expect(edge.getEvents()).toEqual([]);
    expect(getHistoryReplies([edge])).toEqual([]);
    expect(takePageHistoryEvents(edge)).toEqual([]);
  });

  it('keeps no replies for the other views, and a redaction of an older event stays out quietly', async () => {
    const { mx, room, edge } = setup([
      {
        ...raw('$redaction', 4),
        type: 'm.room.redaction',
        redacts: '$gone',
        content: {},
      } as IRoomEvent,
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$gone', 1),
    ]);
    const warn = vi.spyOn(logger, 'warn');

    await paginateRoomHistory(mx, room, edge, true, 50, false);

    const warnings = warn.mock.calls.map((args) => args.join(' '));
    warn.mockRestore();
    expect(warnings.filter((text) => /cannot be added|does not belong/.test(text))).toEqual([]);
    expect(edge.getEvents().map((event) => event.getId())).toEqual(['$gone', '$root']);
    expect(getHistoryReplies([edge])).toEqual([]);
  });

  it('shows an edit that came with a newer page once its reply arrives', async () => {
    const { mx, room, edge, request } = setup([raw('$edit', 4, editOf('$reply')), raw('$b', 3)]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    request.mockImplementation(async () => ({
      chunk: [raw('$reply', 2, inThread), raw('$root', 1)],
      start: 'oldest',
      end: undefined,
    }));

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

    const [reply] = getHistoryReplies([edge]) as [MatrixEvent];
    await vi.waitFor(() => expect(reply.replacingEvent()?.getId()).toBe('$edit'));
    expect(edge.getPaginationToken(Direction.Backward)).toBeNull();
  });
});

describe('takePageHistoryEvents', () => {
  it('hands the cache each page thread events once, with a reaction that came before its reply', async () => {
    const { mx, room, edge, request } = setup([reactionTo('$reply'), raw('$b', 4)]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    // The reaction's reply, and so its thread, is not known yet.
    expect(takePageHistoryEvents(edge)).toEqual([]);

    request.mockImplementation(async () => ({
      chunk: [raw('$edit', 3, editOf('$reply')), raw('$reply', 2, inThread), raw('$root', 1)],
      start: 'oldest',
      end: undefined,
    }));
    await paginateRoomHistory(mx, room, edge, true, 50, true);

    const held = takePageHistoryEvents(edge);
    expect(held.map((event) => [event.getId(), event.threadRootId])).toEqual([
      ['$edit', '$root'],
      ['$reply', '$root'],
      ['$reaction', '$root'],
    ]);
    expect(takePageHistoryEvents(edge)).toEqual([]);
  });

  it.each(['thread', 'room', 'encrypted room'])(
    'restores the winning answer after Classic caches a question in %s history',
    async (scope) => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      onTestFinished(() => {
        resetCacheStoreForTesting();
        vi.unstubAllGlobals();
      });
      const agent = '@mindroom_code:example.org';
      const winner = '@bob:example.org';
      const loser = '@charlie:example.org';
      const question = {
        ...raw('$question', 2, {
          ...(scope === 'thread' ? inThread : {}),
          'io.mindroom.interactive': {
            question_text: 'Which report?',
            options: { '✅': 'Good', '1': 'Good', '❌': 'Bad', '2': 'Bad' },
          },
        }),
        sender: agent,
      };
      const answer: IRoomEvent = {
        ...raw('$winner', 5),
        sender: agent,
        type: INTERACTIVE_ANSWER_EVENT,
        content: {
          version: 1,
          revision_event_id: '$question',
          selection_key: '1',
          answerer_user_id: winner,
          'io.mindroom.suppress_push': true,
          'm.relates_to': { rel_type: 'm.reference', event_id: '$question' },
        },
      };
      const reaction: IRoomEvent = {
        ...reactionTo('$question'),
        sender: loser,
        origin_server_ts: 6,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$question', key: '❌' } },
      };
      const encrypted = scope === 'encrypted room';
      const clear = { type: answer.type, content: answer.content };
      const sealed = {
        ...answer,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': answer.content['m.relates_to'], ciphertext: 'opaque' },
      };
      const { mx, room, edge, request } = setup(
        encrypted
          ? [sealed, raw('$newer', 4), question, raw('$root', 1)]
          : [reaction, answer, raw('$newer', 4)]
      );
      if (encrypted) vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
      const pageIds = (timeline: typeof edge) => timeline.getEvents().map((event) => event.getId());
      const viewer = mx.getSafeUserId();
      trustAgentsOfViewer(viewer);
      const sessionId = createSessionId(mx.getHomeserverUrl(), viewer);
      const { persistRoomEventCache } = createEnginePersistFacade({ sessionId }).forRoom(room);
      const persist = (ids: string[]) =>
        persistRoomEventCache([
          ...edge.getEvents().filter((event) => ids.includes(event.getId() ?? '')),
          ...takePageHistoryEvents(edge),
        ]);
      if (!encrypted) {
        await paginateRoomHistory(mx, room, edge, true, 50, true);
        expect(pageIds(edge)).toEqual(['$newer']);
        persist(['$newer']);
        await vi.waitFor(async () =>
          expect(await loadCachedRoomEvent(sessionId, ROOM_ID, '$newer')).toBeDefined()
        );
        request.mockResolvedValue({ chunk: [question, raw('$root', 1)], start: 'oldest' });
      }
      await paginateRoomHistory(mx, room, edge, true, 50, true);

      const selected = (currentRoom: Room, timeline: typeof edge) => {
        const replies = getShownHistoryReplies(currentRoom, [timeline], FILTERS);
        expect(replies.map((reply) => reply.getId())).toEqual(scope === 'thread' ? ['$question'] : []);
        expect(pageIds(timeline)).not.toContain('$winner');
        const event = (scope === 'thread' ? replies : timeline.getEvents()).find(
          (candidate) => candidate.getId() === '$question'
        );
        const shown = event && readLiveQuestion({ event, content: event.getContent() });
        return shown && readRoomQuestionAnswer(currentRoom, shown, viewer);
      };
      const expected = { key: '✅', senderId: winner };
      expect(selected(room, edge)).toEqual(encrypted ? undefined : expected);
      persist(['$root', '$question', ...(encrypted ? ['$newer'] : [])]);
      await vi.waitFor(async () =>
        expect(await loadCachedRoomEvent(sessionId, ROOM_ID, '$root')).toBeDefined()
      );

      if (encrypted) resetCacheStoreForTesting();
      const { mx: coldMx, room: coldRoom, edge: coldEdge } = setup([]);
      if (scope === 'thread') {
        await vi.waitFor(async () =>
          expect(await loadCachedThreadEvent(sessionId, ROOM_ID, '$root', '$reaction')).toBeDefined()
        );
        await keepCachedHistoryReplies({
          mx: coldMx,
          room: coldRoom,
          timeline: coldEdge,
          sessionId,
          from: { eventId: '$root', ts: 1 },
        });
      } else {
        const { events, beforeToken } = await loadLatestCachedRoomEvents(sessionId, ROOM_ID, 50);
        if (encrypted) {
          expect(events.find((event) => event.event_id === '$winner')).toMatchObject(sealed);
          vi.spyOn(coldMx, 'decryptEventIfNeeded').mockImplementation((event) =>
            event.isEncrypted()
              ? event.attemptDecryption({ decryptEvent: async () => ({ clearEvent: clear }) })
              : Promise.resolve()
          );
        }
        await prependCachedRoomTimeline({
          mx: coldMx,
          room: coldRoom,
          events: events.map(coldMx.getEventMapper()).reverse(),
          firstTimeline: coldEdge,
          beforeToken,
          showThreadRepliesInRoom: true,
        });
        expect(pageIds(coldEdge)).toEqual(['$root', '$question', '$newer']);
      }
      await vi.waitFor(() => expect(selected(coldRoom, coldEdge)).toEqual(expected));
    }
  );
});

describe('getShownHistoryReplies', () => {
  it('passes the kept replies through the filters of the room rows', async () => {
    const { mx, room, edge } = setup([
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$note', 1),
    ]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);

    expect(getShownHistoryReplies(room, [edge], FILTERS).map((event) => event.getId())).toEqual([
      '$reply',
    ]);
    const ignored = { ...FILTERS, ignoredUsersSet: new Set(['@agent:example.org']) };
    expect(getShownHistoryReplies(room, [edge], ignored)).toEqual([]);
  });
});
