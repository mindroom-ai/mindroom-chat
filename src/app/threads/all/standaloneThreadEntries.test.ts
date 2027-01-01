// @vitest-environment jsdom
import {
  createClient,
  EventStatus,
  MatrixEvent,
  RoomEvent,
  SyncState,
  ClientEvent,
  EventTimelineSet,
  ThreadFilterType,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DuplicateStrategy } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import { afterEach, expect, it, vi } from 'vitest';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import { loadRoomThreads, roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { keepNewerEditsOnMappedCopies } from '../../matrix/client/mappedCopyEdits';
import { relistThreadsAfterGaps } from '../../matrix/client/threadListGaps';
import { closeClient, onClientClose } from '../../matrix/client/closeClient';
import {
  observeActiveRunsSync,
  MINDROOM_ACTIVE_RUNS_EVENT,
} from '../../matrix/protocol/activeRunsContract';
import { registerTrustClient, setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../../matrix/protocol/backgroundJobsContract';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../matrix/protocol/scheduledTaskContract';
import { keepUnthreadedReceiptEvents } from '../../matrix/receiptReadTs';
import {
  clearSeenThreadRoots,
  forgetReadThreadRoots,
  rememberSeenThreadRoot,
} from '../../matrix/seenThreadRoots';
import * as index from '../cross-room/crossRoomThreadIndex';
import {
  getThreadSignalChangeReader,
  subscribeRoomSignals,
} from '../cross-room/threadSignalsReader';
import {
  clearPendingThreadTag,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../tags/threadTagPending';
import * as discovery from './standaloneThreadEntries';
import type { StandaloneEvidence } from './standaloneThreadEntries';

const USER = '@reader:example.org';
const WRITER = '@writer:example.org';
const AGENT = '@mindroom_agent:example.org';
const NOW = 100_000;
const ROOT_TS = NOW - 10;
const RUN_TTL = 30_000;
const RUN_DEADLINE = ROOT_TS + RUN_TTL + 1;
const clients: ReturnType<typeof createClient>[] = [];
const fixture = (track = true) => {
  vi.setSystemTime(NOW);
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER, timelineSupport: true });
  clients.push(mx);
  observeActiveRunsSync(mx);
  keepNewerEditsOnMappedCopies(mx);
  onClientClose(mx, relistThreadsAfterGaps(mx));
  const sync = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => true });
  const makeRoom = (id: string) => {
    const room = sync.createRoom(id);
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    mx.emit(ClientEvent.Room, room);
    return room;
  };
  const room = makeRoom('!test:example.org');
  if (track) getThreadSignalChangeReader(mx);
  registerTrustClient(mx);
  keepUnthreadedReceiptEvents(mx);
  const event = (id: string, content: object = {}, raw: Partial<MatrixEvent['event']> = {}) =>
    mx.getEventMapper()({
      room_id: room.roomId,
      event_id: id,
      sender: WRITER,
      type: 'm.room.message',
      origin_server_ts: ROOT_TS,
      content: { msgtype: 'm.text', body: 'root', ...content },
      ...raw,
    });
  const state = (type: string, content: object, stateKey = '', sender = AGENT) =>
    room.currentState.setStateEvents([
      event(`$${type}`, {}, { type, state_key: stateKey, sender, content }),
    ]);
  const add = (event: MatrixEvent) => room.addLiveEvents([event], { addToState: false });
  state('m.room.create', { room_version: '11' });
  const root = event('$root');
  const edit = (body: string) =>
    event('$edit', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': { msgtype: 'm.text', body },
    });
  const pending = () => {
    const echo = event('~pending', {}, { sender: USER, origin_server_ts: 0 });
    echo.setStatus(EventStatus.SENDING);
    room.addPendingEvent(echo, 'txn');
    return echo;
  };
  const run = () =>
    state(
      MINDROOM_ACTIVE_RUNS_EVENT,
      { version: 1, updated_at: NOW, ttl_ms: RUN_TTL, threads: [{ thread_id: '$root' }] },
      AGENT
    );
  const schedule = () =>
    state(
      MINDROOM_SCHEDULED_TASK_EVENT,
      { status: 'pending', thread_id: '$root', execute_at: new Date(NOW + 10).toISOString() },
      '$task'
    );
  const tag = (time: number, setBy = USER) =>
    setPendingThreadTag(room, '$root', 'resolved', {
      set_by: setBy,
      set_at: new Date(time).toISOString(),
    });
  const read = () => discovery.readStandaloneEvidence(room, USER, Date.now());
  const facts = <T>(select: (input: discovery.StandaloneRoomEntries) => T) =>
    select(discovery.scanStandaloneThreadEntries(room, USER));
  const roster = () => {
    state('m.room.power_levels', { users: { [AGENT]: 100 } });
    state('io.mindroom.router', { user_id: AGENT });
    state('io.mindroom.accounts', { accounts: [WRITER] }, AGENT);
  };
  return {
    mx,
    room,
    makeRoom,
    event,
    state,
    add,
    root,
    edit,
    pending,
    run,
    schedule,
    tag,
    roster,
    read,
    facts,
  };
};

afterEach(() => {
  clients.splice(0).forEach(closeClient);
  clearSeenThreadRoots(USER);
  resetPendingThreadTagsForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Fixture = ReturnType<typeof fixture>;
type MutationCase = {
  name: string;
  prepare?: (f: Fixture) => unknown;
  mutate: (f: Fixture) => unknown;
  fact: (result: discovery.StandaloneRoomEntries, f: Fixture) => unknown;
  expected: unknown;
  requiresRevocation?: boolean;
  uncacheableBefore?: boolean;
};
const status =
  (key: keyof index.CrossRoomThreadIndexEntry['threadRecord']['status']) =>
  ({ entries }: discovery.StandaloneRoomEntries) =>
    entries[0]?.threadRecord.status[key];
const ids = ({ entries }: discovery.StandaloneRoomEntries) =>
  entries.map((row) => row.threadRootId);
const preview = ({ entries }: discovery.StandaloneRoomEntries) => entries[0]?.rootPreviewText;
const silent = (f: Fixture) => f.add(f.event('$silent', { 'io.mindroom.silent_scheduled': true }));
const mutation = (
  name: string,
  mutate: MutationCase['mutate'],
  fact: MutationCase['fact'],
  expected: unknown,
  options?: Pick<MutationCase, 'prepare' | 'requiresRevocation' | 'uncacheableBefore'>
): MutationCase => ({ name, mutate, fact, expected, ...options });

const cases = {
  timeline: [
    mutation('first insertion', (f) => f.add(f.root), ids, ['$root'], { prepare: () => {} }),
    mutation('off-index edit', (f) => f.add(f.edit('edited')), preview, 'edited'),
    mutation(
      'silent in-place redaction',
      (f) =>
        f.root.makeRedacted(
          f.event('$redaction', {}, { type: 'm.room.redaction', redacts: '$root' }),
          f.room,
          false
        ),
      ids,
      []
    ),
    mutation(
      'same-size bundled edit tombstone change',
      (f) => {
        f.room.redactedBundledEdits.delete('$unrelated');
        f.room.redactedBundledEdits.add('$edit');
      },
      preview,
      'root',
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.root.makeReplaced(f.edit('edited'));
          f.room.redactedBundledEdits.add('$unrelated');
        },
      }
    ),
    mutation(
      'replacement event',
      (f) => f.root.makeReplaced(f.edit('replaced')),
      preview,
      'replaced'
    ),
    mutation(
      'late decryption',
      (f) =>
        f.room.findEventById('$encrypted')!.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body: 'clear' } },
          }),
        } as unknown as CryptoBackend),
      preview,
      'clear',
      {
        prepare: (f) => f.add(f.event('$encrypted', {}, { type: 'm.room.encrypted', content: {} })),
      }
    ),
    mutation(
      'local echo confirmation',
      (f) =>
        f.add(f.event('$confirmed', {}, { sender: USER, unsigned: { transaction_id: 'txn' } })),
      ids,
      ['$confirmed'],
      { prepare: (f) => f.pending(), uncacheableBefore: true }
    ),
    mutation(
      'local echo failure',
      (f) => f.room.updatePendingEvent(f.room.findEventById('~pending')!, EventStatus.NOT_SENT),
      status('hasFailedSend'),
      true,
      { prepare: (f) => f.pending(), uncacheableBefore: true }
    ),
    mutation('live timeline reset', (f) => f.room.resetLiveTimeline('back', null), ids, []),
    mutation('limited sync overlap', (f) => f.room.emit(RoomEvent.LimitedSyncThreadOverlap), ids, [
      '$root',
    ]),
  ],
  thread: [
    mutation(
      'first reply promotes root',
      async (f) => {
        vi.spyOn(f.mx, 'supportsThreads').mockReturnValue(true);
        await f.add(
          f.event('$reply', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } })
        );
      },
      status('replyCount'),
      1
    ),
    mutation(
      'mapper adds a standalone bundle without a thread model',
      (f) => f.event('$root', {}, { unsigned: { 'm.relations': { 'm.thread': { count: 3 } } } }),
      status('replyCount'),
      3
    ),
    mutation(
      'SDK summary adds a title without an event',
      (f) => {
        const title = f.event('$title', {
          msgtype: 'm.notice',
          'io.mindroom.thread_summary': { version: 1, summary: 'listed title' },
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        });
        f.room.getThread('$root')?.setServerThreadSummary({
          unsigned: {
            'm.relations': { 'm.thread': { count: 1, 'io.mindroom.title': title.event } },
          },
        });
      },
      ({ entries }) => entries[0]?.threadRecord.presentation.summaryText,
      'listed title',
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.room.createThread('$root', f.root, [], false);
        },
      }
    ),
    mutation(
      'listing completes',
      async (f) => {
        vi.spyOn(f.room, 'fetchRoomThreads').mockResolvedValue(undefined);
        await loadRoomThreads(f.room);
      },
      (_, f) => roomThreadListIsListed(f.room),
      true
    ),
    mutation(
      'refresh does not change listing completeness',
      (f) => loadRoomThreads(f.room),
      (_, f) => roomThreadListIsListed(f.room),
      true,
      {
        prepare: async (f) => {
          await f.add(f.root);
          vi.spyOn(f.room, 'fetchRoomThreads').mockResolvedValue(undefined);
          await loadRoomThreads(f.room);
        },
        requiresRevocation: false,
      }
    ),
    mutation(
      'unversioned pending reply',
      (f) => {
        const reply = f.event(
          '~reply',
          { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
          { sender: USER }
        );
        reply.setStatus(EventStatus.SENDING);
        trackPendingThreadEvent(reply, f.room);
      },
      status('hasPendingSend'),
      true
    ),
  ],
  reads: [
    mutation(
      'receipt target hydrates without timeline insertion',
      (f) => f.room.addKnownEvent(f.event('$missing', {}, { origin_server_ts: NOW })),
      status('isUnread'),
      false,
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.room.addReceipt(
            f.event(
              '$receipt',
              {},
              {
                type: 'm.receipt',
                content: { $missing: { 'm.read': { [USER]: { thread_id: 'main', ts: 1 } } } },
              }
            )
          );
        },
      }
    ),
    mutation(
      'seen-root pruning',
      (f) => forgetReadThreadRoots(USER, f.room.roomId, NOW),
      status('isUnread'),
      true,
      {
        prepare: async (f) => {
          await f.add(f.root);
          rememberSeenThreadRoot(USER, f.room.roomId, f.root, 0);
        },
      }
    ),
    mutation(
      'seen changes from another tab',
      (f) =>
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: `mindroom.seenThreadRoots:${encodeURIComponent(USER)}`,
            newValue: JSON.stringify({ [f.room.roomId]: { $root: NOW } }),
          })
        ),
      status('isUnread'),
      false
    ),
  ],
  metadata: [
    mutation(
      'member role changes',
      (f) => f.state('m.room.power_levels', { users: { [AGENT]: 0 } }),
      ids,
      ['$silent'],
      {
        prepare: (f) => {
          f.roster();
          return silent(f);
        },
      }
    ),
    mutation(
      'unchanged roster replays',
      (f) => f.state('io.mindroom.accounts', { accounts: [WRITER] }, AGENT),
      ids,
      ['$root'],
      {
        prepare: async (f) => {
          f.roster();
          await f.add(f.root);
        },
      }
    ),
  ],
  workflow: [
    mutation(
      'same pending key gets a second value',
      (f) => f.tag(2, WRITER),
      status('resolvedByUserId'),
      WRITER,
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.tag(1);
        },
      }
    ),
    mutation(
      'pending tag ABA rolls back',
      (f) => {
        f.tag(1);
        f.tag(2);
        clearPendingThreadTag(f.room, '$root', 'resolved');
      },
      status('isResolved'),
      false
    ),
    mutation(
      'pin blocks pending resolution',
      (f) => f.state('m.room.pinned_events', { pinned: ['$root'] }),
      status('isResolved'),
      false,
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.tag(1);
        },
      }
    ),
    mutation(
      'job appears',
      (f) =>
        f.state(
          MINDROOM_BACKGROUND_JOBS_EVENT,
          {
            jobs: [
              {
                job_id: 'job',
                thread_id: '$root',
                kind: 'task',
                tool: 'test',
                status: 'running',
                started_at: 'now',
              },
            ],
          },
          AGENT
        ),
      status('hasBackgroundJob'),
      true
    ),
    mutation(
      'run state is replayed',
      (f) =>
        f.mx.emit(ClientEvent.Sync, SyncState.Prepared, null, {
          nextSyncToken: 'cache',
          catchingUp: false,
          fromCache: true,
        }),
      status('isStreaming'),
      false,
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.run();
        },
      }
    ),
  ],
  authority: [
    mutation(
      'interrupted sync cannot regain old evidence',
      (f) => {
        f.mx.emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
        expect(f.read()).toBeUndefined();
        f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
      },
      ids,
      ['$root']
    ),
    mutation(
      'global trust changes with zero subscribers',
      () => setKnownMindroomAgents(USER, new Set([WRITER])),
      ids,
      [],
      { prepare: silent }
    ),
  ],
  clock: [
    mutation(
      'schedule expires',
      () => vi.setSystemTime(NOW + 10),
      status('scheduledTaskCount'),
      0,
      {
        prepare: async (f) => {
          await f.add(f.root);
          f.schedule();
        },
      }
    ),
    mutation('run expires', () => vi.setSystemTime(RUN_DEADLINE), status('isStreaming'), false, {
      prepare: async (f) => {
        await f.add(f.root);
        f.run();
      },
    }),
    mutation('clock goes backwards', () => vi.setSystemTime(NOW - 1), ids, ['$root']),
  ],
} satisfies Record<keyof StandaloneEvidence, readonly MutationCase[]>;

for (const [source, casesForSource] of Object.entries(cases)) {
  expect(casesForSource.length).toBeGreaterThan(0);
  it.each<MutationCase>(casesForSource)(
    `closed mutations invalidate or match a fresh room: ${source}, $name`,
    async (test) => {
      const f = fixture();
      const unsubscribe = subscribeRoomSignals(f.mx, f.room.roomId, vi.fn());
      if (test.prepare) await test.prepare(f);
      else await f.add(f.root);
      const before = f.read();
      if (test.uncacheableBefore) expect(before).toBeUndefined();
      else expect(before).toBeDefined();
      const previousFacts = f.facts((result) => test.fact(result, f));
      unsubscribe();
      await test.mutate(f);
      const after = f.read();
      const freshFacts = f.facts((result) => test.fact(result, f));
      expect(freshFacts).toEqual(test.expected);
      const reuseAllowed = !!before && !!after && discovery.canReuseStandalone(before, after);
      if (reuseAllowed) expect(previousFacts).toEqual(freshFacts);
      expect(reuseAllowed).toBe(test.requiresRevocation === false);
    }
  );
}

it('proves a clean mixed room without enumerating threads or events', async () => {
  const f = fixture();
  await f.add(f.root);
  const listed = new EventTimelineSet(
    f.room,
    { timelineSupport: true },
    undefined,
    undefined,
    ThreadFilterType.All
  );
  f.room.threadsTimelineSets[0] = listed;
  vi.spyOn(f.mx, 'supportsThreads').mockReturnValue(true);
  const independentlyListed = f.event('$listed');
  const reply = f.event('$listedReply', {
    'm.relates_to': { rel_type: 'm.thread', event_id: '$listed' },
  });
  expect(f.room.createThread('$listed', independentlyListed, [reply], false).length).toBe(1);
  const options = {
    duplicateStrategy: DuplicateStrategy.Replace,
    fromCache: false,
    addToState: false,
  };
  listed.addLiveEvent(independentlyListed, options);
  const editCopy = (body: string) =>
    new MatrixEvent({
      ...f.root.event,
      unsigned: {
        'm.relations': { 'm.replace': { ...f.edit(body).event, origin_server_ts: NOW } },
      },
    });
  listed.addLiveEvent(editCopy('listed copy'), options);
  expect(f.facts(ids)).toEqual(['$root']);
  expect(f.facts(preview)).toBe('listed copy');
  const hidden = f.event('$excluded', { msgtype: 'm.notice' });
  await f.add(hidden);
  listed.addLiveEvent(hidden, options);
  expect(f.facts(ids)).toEqual(['$root']);
  f.room.addReceipt(
    f.event(
      '$ordinaryReceipt',
      {},
      {
        type: 'm.receipt',
        content: { $listedReply: { 'm.read': { [USER]: { ts: NOW } } } },
      }
    )
  );
  const other = f.makeRoom('!other:example.org');
  const before = f.read();
  expect(before).toBeDefined();
  // Isolate the clean read from hints warmed by receipt handling or the baseline scan.
  // eslint-disable-next-line dot-notation
  f.room['threadByFoundEventId'].clear();
  const events = f.room.getLiveTimeline().getEvents();
  const spies = [
    vi.spyOn(f.room, 'findEventById'),
    vi.spyOn(f.room, 'getThreads'),
    vi.spyOn(index, 'buildCrossRoomThreadIndexEntry'),
    vi.spyOn(f.mx, 'decryptEventIfNeeded'),
    vi.spyOn(events, 'forEach'),
    vi.spyOn(events, Symbol.iterator),
    vi.spyOn(events, 'map'),
  ];
  setPendingThreadTag(other, '$other', 'resolved', {
    set_by: USER,
    set_at: new Date(1).toISOString(),
  });
  expect(discovery.canReuseStandalone(before!, f.read()!)).toBe(true);
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
  listed.addLiveEvent(editCopy('silent replacement'), options);
  expect(f.facts(preview)).toBe('silent replacement');
  expect(discovery.canReuseStandalone(before!, f.read()!)).toBe(false);
  const updated = f.read()!;
  listed.addLiveEvent(
    new MatrixEvent({ ...hidden.event, content: { body: 'new listed copy' } }),
    options
  );
  expect(f.facts(ids)).toEqual(['$root']);
  expect(discovery.canReuseStandalone(updated, f.read()!)).toBe(false);
});

it('misses an echo already pending when the signal producer starts', async () => {
  const f = fixture(false);
  expect(f.read()).toBeUndefined();
  const echo = f.pending();
  getThreadSignalChangeReader(f.mx);
  expect(f.facts(ids)).toEqual([echo.getId()]);
  expect(f.read()).toBeUndefined();
  f.room.updatePendingEvent(echo, EventStatus.NOT_SENT);
  f.room.updatePendingEvent(echo, EventStatus.CANCELLED);
  expect(f.read()).toBeDefined();
});

it('sets the first of the schedule and run deadlines without relying on a timer', async () => {
  const f = fixture();
  await f.add(f.root);
  f.run();
  f.schedule();
  expect(f.read()?.clock.nextExpiryTs).toBe(NOW + 10);
  vi.setSystemTime(NOW + 10);
  expect(f.read()?.clock.nextExpiryTs).toBe(RUN_DEADLINE);
});
