// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {
  createClient,
  EventStatus,
  MatrixEvent,
  RoomEvent,
  SyncState,
  ClientEvent,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { readDeepTraceSnapshot, setDeepTraceEnabled } from '../../diagnostics/deepTrace';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import { loadRoomThreads, roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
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
import { getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import {
  clearPendingThreadTag,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../tags/threadTagPending';
import * as discovery from './standaloneThreadEntries';
import {
  catchUpStandaloneRows,
  keptStandaloneRows,
  recheckStandaloneRows,
  scanStandaloneRows,
} from './standaloneRows';
import { joinedSdkRoomFactory } from '../../../test/utils/joinedSdkRoom';

const USER = '@reader:example.org';
const WRITER = '@writer:example.org';
const AGENT = '@mindroom_agent:example.org';
const NOW = 100_000;
const ROOT_TS = NOW - 10;
const RUN_TTL = 30_000;
const RUN_DEADLINE = ROOT_TS + RUN_TTL + 1;
const clients: ReturnType<typeof createClient>[] = [];
const fixture = () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER, timelineSupport: true });
  clients.push(mx);
  observeActiveRunsSync(mx);
  keepNewerEditsOnMappedCopies(mx);
  onClientClose(mx, relistThreadsAfterGaps(mx));
  const makeRoom = joinedSdkRoomFactory(mx);
  const room = makeRoom('!test:example.org');
  getThreadSignalChangeReader(mx);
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
  };
};

afterEach(() => {
  clients.splice(0).forEach(closeClient);
  clearSeenThreadRoots(USER);
  setKnownMindroomAgents(USER, new Set());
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
  options?: Pick<MutationCase, 'prepare'>
): MutationCase => ({ name, mutate, fact, expected, ...options });

// Review all mutable dependencies of the standalone builder here, including dependencies of
// helpers it calls. Adding a stateful read requires a disconnected mutation under its source.
const reviewedBuilderInputs = {
  timeline: 'live root, visibility, related edits, decryption and cached event copies',
  thread: 'SDK models, pending echoes, reply bounds, unsigned previews and listing state',
  reads: 'own receipt boundary, receipt proof and locally seen roots',
  metadata: 'room name, member labels and roles, encryption and loaded roster',
  workflow: 'committed and optimistic tags, pins, jobs, schedules and active runs',
  authority: 'joined exact Room, viewer and agent trust',
  clock: 'workflow deadlines and unstable activity clocks',
} as const;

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
      { prepare: (f) => f.pending() }
    ),
    mutation(
      'local echo failure',
      (f) => f.room.updatePendingEvent(f.room.findEventById('~pending')!, EventStatus.NOT_SENT),
      status('hasFailedSend'),
      true,
      { prepare: (f) => f.pending() }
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
      'pin not sent yet reopens a resolved root',
      (f) => {
        vi.spyOn(f.mx, 'getStateEvent').mockReturnValue(new Promise(() => {}));
        void setRoomEventPinned(f.mx, f.room, '$root', true);
      },
      status('isResolved'),
      false,
      {
        prepare: async (f) => {
          f.state('m.room.power_levels', { users: { [USER]: 100 } });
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
} satisfies Record<keyof typeof reviewedBuilderInputs, readonly MutationCase[]>;

const plain = (entry: index.CrossRoomThreadIndexEntry) =>
  JSON.parse(
    JSON.stringify(entry, (key, value: unknown) =>
      key === 'room' || key === 'generation'
        ? undefined
        : value instanceof Map
          ? [...(value as Map<unknown, unknown>)]
          : value && typeof (value as { getId?: unknown }).getId === 'function'
            ? (value as MatrixEvent).getId()
            : value
    )
  ) as unknown;

// No counter, reference or text tells of these. Only the check behind the list corrects them.
const LEFT_TO_THE_RECHECK = [
  'same-size bundled edit tombstone change',
  'mapper adds a standalone bundle without a thread model',
  'SDK summary adds a title without an event',
  'unversioned pending reply',
];

for (const source of Object.keys(reviewedBuilderInputs) as (keyof typeof reviewedBuilderInputs)[]) {
  it.each<MutationCase>(cases[source] as readonly MutationCase[])(
    `a closed list: ${source}, $name`,
    async (test) => {
      const f = fixture();
      if (test.prepare) await test.prepare(f);
      else await f.add(f.root);
      vi.advanceTimersByTime(5);
      scanStandaloneRows(f.mx, f.room, USER);
      const builds = vi.spyOn(discovery, 'scanStandaloneThreadEntries');
      catchUpStandaloneRows(f.mx, [f.room], USER);
      expect(builds).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5);
      await test.mutate(f);
      catchUpStandaloneRows(f.mx, [f.room], USER);
      const kept = () => keptStandaloneRows([f.room]).get(f.room.roomId)!;
      const shown = () => JSON.stringify(kept().entries.map(plain));
      const fresh = () =>
        JSON.stringify(discovery.scanStandaloneThreadEntries(f.room, USER).entries.map(plain));
      expect(shown() === fresh()).toBe(!LEFT_TO_THE_RECHECK.includes(test.name));

      const done = vi.fn();
      void recheckStandaloneRows(f.mx, [f.room], USER, new AbortController().signal, done);
      // No longer than that: a row without a server time is dated when it is read.
      await vi.advanceTimersByTimeAsync(1001);
      expect(done).toHaveBeenCalledOnce();
      expect(shown()).toBe(fresh());
      expect(test.fact(kept(), f)).toEqual(test.expected);
    }
  );
}

const redaction = (f: Fixture, target: string, raw: Partial<MatrixEvent['event']> = {}) =>
  f.event('$redaction', {}, { type: 'm.room.redaction', redacts: target, content: {}, ...raw });
const SECRET = 'the words that were deleted';
const secretRoot = (f: Fixture) => f.event('$secret', { body: SECRET }, { sender: USER });
const secretEdit = (f: Fixture) =>
  f.event(
    '$edit',
    {
      body: `* ${SECRET}`,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': { msgtype: 'm.text', body: SECRET },
    },
    { sender: WRITER }
  );

// Each of these deletes the text a kept row shows, by another route and with no list open.
it.each<[string, (f: Fixture) => unknown, (f: Fixture) => unknown]>([
  [
    'a message, by a synced redaction',
    (f) => f.add(secretRoot(f)),
    (f) => f.add(redaction(f, '$secret', { sender: USER })),
  ],
  [
    'a message, in place and without an event',
    (f) => f.add(secretRoot(f)),
    (f) => f.room.findEventById('$secret')!.makeRedacted(redaction(f, '$secret'), f.room, false),
  ],
  [
    'an edit in the timeline, by a synced redaction',
    async (f) => {
      await f.add(f.root);
      await f.add(secretEdit(f));
    },
    (f) => f.add(redaction(f, '$edit', { sender: WRITER })),
  ],
  [
    'an edit only the server bundled, by a synced redaction',
    (f) =>
      f.add(
        f.event('$root', {}, { unsigned: { 'm.relations': { 'm.replace': secretEdit(f).event } } })
      ),
    (f) => f.add(redaction(f, '$edit', { sender: WRITER })),
  ],
  [
    'an edit the room does not hold, in place and without an event',
    async (f) => {
      await f.add(f.root);
      f.room.findEventById('$root')!.makeReplaced(secretEdit(f));
    },
    (f) =>
      f.room
        .findEventById('$root')!
        .replacingEvent()!
        .makeRedacted(redaction(f, '$edit'), f.room, false),
  ],
])('never brings back %s', async (_name, prepare, remove) => {
  const f = fixture();
  await prepare(f);
  vi.advanceTimersByTime(5);
  const text = () =>
    JSON.stringify(keptStandaloneRows([f.room]).get(f.room.roomId)!.entries.map(plain));
  scanStandaloneRows(f.mx, f.room, USER);
  expect(text()).toContain(SECRET);
  catchUpStandaloneRows(f.mx, [f.room], USER);
  expect(text()).toContain(SECRET);
  await remove(f);
  catchUpStandaloneRows(f.mx, [f.room], USER);
  expect(text()).not.toContain(SECRET);
});

it('reads in slices, and the next check takes up what an interrupted one left', async () => {
  const f = fixture();
  const rooms = ['!one:example.org', '!two:example.org', '!three:example.org'].map(f.makeRoom);
  const roots = rooms.map((room) => f.event(`$${room.roomId}`, {}, { room_id: room.roomId }));
  await Promise.all(rooms.map((room, i) => room.addLiveEvents([roots[i]!], { addToState: false })));
  rooms.forEach((room) => scanStandaloneRows(f.mx, room, USER));
  roots.forEach((root) => {
    root.event.content!.body = 'changed in place';
  });
  const changed = () =>
    [...keptStandaloneRows(rooms).values()].filter((rows) => preview(rows) === 'changed in place')
      .length;
  // Every look at the clock takes longer than a slice may.
  let clock = 1e6;
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000));

  const first = new AbortController();
  const done = vi.fn();
  void recheckStandaloneRows(f.mx, rooms, USER, first.signal, done);
  await vi.advanceTimersByTimeAsync(999);
  expect(changed()).toBe(0);
  while (!changed()) await vi.advanceTimersByTimeAsync(1);
  expect(changed()).toBe(1);
  first.abort();
  await vi.advanceTimersByTimeAsync(5000);
  expect(changed()).toBe(1);
  expect(done).not.toHaveBeenCalled();

  void recheckStandaloneRows(f.mx, rooms, USER, new AbortController().signal, done);
  await vi.advanceTimersByTimeAsync(5000);
  expect(changed()).toBe(3);
  expect(done).toHaveBeenCalledOnce();
});

it('leaves a trace of a change that only the check found', async () => {
  await setDeepTraceEnabled(true);
  onTestFinished(() => void setDeepTraceEnabled(false));
  const f = fixture();
  await f.add(f.root);
  scanStandaloneRows(f.mx, f.room, USER);
  f.root.event.content!.body = 'changed in place';
  const done = vi.fn();
  void recheckStandaloneRows(f.mx, [f.room], USER, new AbortController().signal, done);
  await vi.advanceTimersByTimeAsync(2000);
  expect(done).toHaveBeenCalledOnce();
  vi.useRealTimers();
  const corrections = async () =>
    (await readDeepTraceSnapshot()).events.filter(
      ({ name }) => name === 'all_threads.rows_corrected'
    );
  expect(await corrections()).toEqual([expect.objectContaining({ data: { rooms: 1 } })]);
});
