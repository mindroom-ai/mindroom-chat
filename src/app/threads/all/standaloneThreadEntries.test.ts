// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  captureCacheStoreWriteLease,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
} from '../../event-store/cache/db';
import {
  captureAllThreadsWriteLease,
  loadAllThreadsCheckpoint,
  notifyAllThreadsInvalidation,
  recordAllThreadsRemovals,
  saveAllThreadsFacts,
  subscribeAllThreadsInvalidation,
  scrubAllThreadsPlaintext,
} from '../../event-store/cache/db/cacheStoreAllThreads';
import { deleteCacheStoreDb } from '../../event-store/cache/db/cacheStoreDb';
import { updateMetaRecord } from '../../event-store/cache/db/cacheStoreMeta';
import { buildRedactedRelationMetaKey } from '../../event-store/cache/db/cacheStoreSchema';
import { createSyncEngine } from '../../event-store/engine';
import { createSessionId } from '../../matrix/session/sessions';
import { useBindArchivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { useBindReplacedRoomsAtom } from '../../matrix/state/replacedRooms';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import { loadRoomThreads, roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import { ENCRYPTED_MESSAGE_PREVIEW } from '../../event-store/threads/threadMessagePreview';
import { keepNewerEditsOnMappedCopies } from '../../matrix/client/mappedCopyEdits';
import { relistThreadsAfterGaps } from '../../matrix/client/threadListGaps';
import {
  closeClient,
  markClientDeactivated,
  notifyRoomAccessRevoked,
  onClientClose,
} from '../../matrix/client/closeClient';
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
import { joinedSdkRoomFactory } from '../../../test/utils/joinedSdkRoom';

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
  const makeRoom = joinedSdkRoomFactory(mx);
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
} satisfies Record<keyof StandaloneEvidence, string>;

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

for (const source of Object.keys(reviewedBuilderInputs) as (keyof StandaloneEvidence)[]) {
  const casesForSource: readonly MutationCase[] = cases[source];
  expect(casesForSource.length, reviewedBuilderInputs[source]).toBeGreaterThan(0);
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

const demand = (f: Fixture, audit = vi.fn()) =>
  discovery.reconcileStandaloneRoom(f.room, USER, Date.now(), audit);
const peek = (f: Fixture, now = Date.now()) => discovery.peekStandaloneRoom(f.room, USER, now);

it('retires the old discovery generation when Vite reevaluates the module without disposing it', async () => {
  const { moduleRunnerTransform, transformWithOxc } = await import('vite');
  const { ESModulesEvaluator, createDefaultImportMeta } = await import('vite/module-runner');
  const file = join(dirname(fileURLToPath(import.meta.url)), 'standaloneThreadEntries.ts');
  const source = await readFile(file, 'utf8');
  const compiled = await transformWithOxc(source, file);
  const transformed = await moduleRunnerTransform(compiled.code, null, file, source);
  if (!transformed) throw new Error('Could not transform standalone discovery');

  // A propagated update reevaluates this dependency with shared hot data, not its dispose callback.
  const data = {};
  const load = async () => {
    const api = {} as typeof discovery;
    const hot: Pick<NonNullable<ImportMeta['hot']>, 'data' | 'dispose'> = {
      data,
      dispose: () => {},
    };
    const loadImport = (id: string): Promise<unknown> => import(id);
    await new ESModulesEvaluator().runInlinedModule(
      {
        __vite_ssr_exports__: api,
        __vite_ssr_import__: loadImport,
        __vite_ssr_dynamic_import__: loadImport,
        __vite_ssr_exportAll__: (exports: object) => Object.assign(api, exports),
        __vite_ssr_exportName__: (name, get) => Object.defineProperty(api, name, { get }),
        __vite_ssr_import_meta__: {
          ...createDefaultImportMeta(file),
          hot: hot as NonNullable<ImportMeta['hot']>,
        },
      },
      transformed.code
    );
    return api;
  };

  const f = fixture();
  await f.add(f.root);
  const old = await load();
  const accepted = old.reconcileStandaloneRoom(f.room, USER, NOW, vi.fn());
  expect(accepted?.entries.map(({ threadRootId }) => threadRootId)).toEqual(['$root']);
  expect(old.peekStandaloneRoom(f.room, USER, NOW)).toBe(accepted);

  const next = await load();
  expect.soft(old.peekStandaloneRoom(f.room, USER, NOW)?.entries).toBeUndefined();
  expect.soft(old.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(false);
  const roomLookup = vi.spyOn(f.mx, 'getRoom');
  const sessionId = createSessionId(f.mx.getHomeserverUrl(), USER);
  notifyAllThreadsInvalidation(sessionId, f.room.roomId);
  expect.soft(roomLookup).not.toHaveBeenCalled();

  const fresh = next.reconcileStandaloneRoom(f.room, USER, NOW, vi.fn());
  expect(fresh?.entries).toEqual(accepted?.entries);
  expect(fresh).not.toBe(accepted);
  expect.soft(old.reconcileStandaloneRoom(f.room, USER, NOW, vi.fn())?.entries).toBeUndefined();
  expect.soft(old.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(false);
  expect(next.peekStandaloneRoom(f.room, USER, NOW)).toBe(fresh);
  notifyRoomAccessRevoked(f.mx, f.room);
  expect.soft(next.peekStandaloneRoom(f.room, USER, NOW)?.entries).toBeUndefined();
  roomLookup.mockClear();
  notifyAllThreadsInvalidation(sessionId, f.room.roomId);
  expect(roomLookup).toHaveBeenCalledExactlyOnceWith(f.room.roomId);
});

it('shares one accepted room but never crosses a session', async () => {
  const f = fixture(false);
  await f.add(f.root);
  const on = vi.spyOn(f.mx, 'on');
  const scan = vi.spyOn(f.room.getLiveTimeline().getEvents(), 'forEach');
  expect(peek(f)).toBeUndefined();
  expect(on).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  const first = demand(f);
  expect(first?.entries.map(({ key }) => key)).toEqual([
    index.getCrossRoomThreadIndexKey(f.room.roomId, '$root'),
  ]);
  expect(demand(f)).toBe(first);
  expect(peek(f)).toBe(first);
  expect(scan).toHaveBeenCalledTimes(1);
  const other = fixture();
  expect(other.room.roomId).toBe(f.room.roomId);
  expect(peek(other)).toBeUndefined();
  expect(discovery.peekStandaloneRoom(f.room, WRITER, NOW)).toBeUndefined();
  const replacement = f.makeRoom(f.room.roomId);
  expect(peek(f)).toBeUndefined();
  expect(discovery.peekStandaloneRoom(replacement, USER, NOW)).toBeUndefined();
  expect(demand(f)).toBeUndefined();
});

it.each(['empty', 'nonempty'] as const)(
  'checks held SDK bundle churn against an %s live timeline',
  async (timeline) => {
    const f = fixture();
    vi.spyOn(f.mx.http, 'authedRequest').mockReturnValue(new Promise(() => {}));
    const held = f.event('$saved');
    const thread = f.room.createThread('$saved', held, [], false);
    if (timeline === 'nonempty') await f.add(f.root);
    const events = f.room.getLiveTimeline().getEvents();
    const scan = vi.spyOn(events, 'forEach');
    const read = demand(f);
    expect(read?.entries.map(({ threadRootId }) => threadRootId)).toEqual(
      timeline === 'empty' ? [] : ['$root']
    );
    scan.mockClear();
    for (let i = 0; i < 3; i++) {
      const before = f.read()!;
      held.setUnsigned({
        'm.relations': { 'm.thread': { count: 1, current_user_participated: false } },
      });
      thread.setServerThreadSummary(held.event);
      const after = f.read()!;
      expect(after.thread.bundles).toBeGreaterThan(before.thread.bundles);
      expect(after.thread.sdk).toBeGreaterThan(before.thread.sdk);
      expect({ ...after, thread: before.thread }).toEqual(before);
      expect(discovery.canReuseStandalone(before, after)).toBe(timeline === 'empty');
      if (timeline === 'empty') {
        expect(peek(f)).toBe(read);
        expect(demand(f)).toBe(read);
      } else {
        expect(peek(f)).toBeUndefined();
        expect(demand(f)?.entries).toEqual(read?.entries);
      }
    }
    expect(scan).toHaveBeenCalledTimes(timeline === 'empty' ? 0 : 3);
    if (timeline === 'empty') {
      await f.add(f.root);
      expect(peek(f)).toBeUndefined();
      expect(demand(f)?.entries.map(({ threadRootId }) => threadRootId)).toEqual(['$root']);
      expect(scan).toHaveBeenCalledOnce();
    }
  }
);

it('a miss is not an empty result', async () => {
  const f = fixture(false);
  expect(peek(f)).toBeUndefined();
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(false);
  const empty = demand(f);
  expect(empty?.entries).toEqual([]);
  expect(peek(f)).toBe(empty);
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(true);
  await f.add(f.root);
  expect(peek(f)).toBeUndefined();
  expect(demand(f)?.entries.map(({ threadRootId }) => threadRootId)).toEqual(['$root']);
  discovery.invalidateStandaloneRoom(f.room);
  expect(peek(f)).toBeUndefined();
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(true);
});

it('invalidated during scan is never acknowledged', async () => {
  const f = fixture();
  await f.add(f.root);
  const before = demand(f);
  f.tag(NOW);
  const audit = vi.fn();
  const events = f.room.getLiveTimeline().getEvents();
  vi.spyOn(events, 'forEach').mockImplementationOnce((visit) => {
    Array.prototype.forEach.call(events, visit);
    discovery.invalidateStandaloneRoom(f.room);
  });
  expect(demand(f, audit)).toBeUndefined();
  expect(peek(f)).toBeUndefined();
  expect(audit).not.toHaveBeenCalled();
  const accepted = demand(f);
  expect(accepted?.entries.map(({ isResolved }) => isResolved)).toEqual([true]);
  expect(accepted).not.toBe(before);
  expect(demand(f)).toBe(accepted);
});

it('reconciles coalesced changes for either subscriber without consuming a dirty flag', async () => {
  const f = fixture(false);
  await f.add(f.event('$older', {}, { origin_server_ts: ROOT_TS - 1 }));
  await f.add(f.root);
  const first = demand(f)!;
  expect(ids(first)).toEqual(['$older', '$root']);
  await f.add(f.edit('covered'));
  const left = vi.fn();
  const right = vi.fn();
  const stopLeft = subscribeRoomSignals(f.mx, f.room.roomId, left);
  const stopRight = subscribeRoomSignals(f.mx, f.room.roomId, right);
  await f.add(f.event('$new'));
  expect(left).toHaveBeenCalled();
  expect(right).toHaveBeenCalled();
  stopLeft();
  stopRight();
  const scan = vi.spyOn(f.room.getLiveTimeline().getEvents(), 'forEach');
  expect(peek(f)).toBeUndefined();
  const updated = demand(f)!;
  expect(ids(updated)).toEqual(['$older', '$root', '$new']);
  expect(updated.entries[0]).toBe(first.entries[0]);
  expect(updated.entries[1]?.rootPreviewText).toBe('covered');
  expect(demand(f)).toBe(updated);
  expect(scan).toHaveBeenCalledTimes(1);

  // SDK evidence can change without changing the visible row, including after subscribers leave.
  f.mx.emit(RoomEvent.MyMembership, f.room, 'join', 'join');
  const equivalent = demand(f)!;
  expect(equivalent).not.toBe(updated);
  expect(equivalent.entries.every((entry, i) => entry === updated.entries[i])).toBe(true);
  expect(Object.isFrozen(equivalent.entries)).toBe(true);
});

it('passes fresh audit candidates to the valid demand, never to another consumer', async () => {
  const f = fixture();
  const candidate = f.event(
    '$audit',
    {},
    {
      type: 'm.room.encrypted',
      content: { ciphertext: 'sample', 'io.mindroom.silent_scheduled': true },
    }
  );
  await f.add(candidate);
  const audit = vi.fn();
  const events = f.room.getLiveTimeline().getEvents();
  vi.spyOn(events, 'forEach').mockImplementationOnce((visit) => {
    Array.prototype.forEach.call(events, visit);
    f.room.name = 'Changed during scan';
  });
  expect(demand(f, audit)).toBeUndefined();
  expect(audit).not.toHaveBeenCalled();
  expect(demand(f, audit)?.entries[0]?.roomName).toBe(f.room.name);
  expect(audit).toHaveBeenCalledExactlyOnceWith(candidate, expect.any(Function));
  const otherAudit = vi.fn();
  expect(demand(f, otherAudit)).toBe(peek(f));
  expect(otherAudit).not.toHaveBeenCalled();
});

it('returns a valid one-shot result without accepting unstable evidence', async () => {
  const f = fixture(false);
  const echo = f.pending();
  const first = demand(f)!;
  expect(ids(first)).toEqual([echo.getId()]);
  expect(peek(f)).toBeUndefined();
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(false);
  expect(demand(f)).not.toBe(first);
  const events = f.room.getLiveTimeline().getEvents();
  vi.spyOn(events, 'forEach').mockImplementationOnce((visit) => {
    Array.prototype.forEach.call(events, visit);
    f.room.updatePendingEvent(echo, EventStatus.NOT_SENT);
  });
  expect(demand(f)).toBeUndefined();
  f.room.updatePendingEvent(echo, EventStatus.CANCELLED);
  expect(demand(f)?.entries).toEqual([]);
  expect(peek(f)).toBeDefined();
});

it('uses the earliest workflow deadline and only advances the clock on committed reads', async () => {
  const f = fixture();
  await f.add(f.root);
  f.run();
  f.schedule();
  const first = demand(f);
  expect(first?.nextExpiryTs).toBe(NOW + 10);
  expect(peek(f, NOW + 9)).toBe(first);
  expect(peek(f, NOW + 1)).toBe(first);
  vi.setSystemTime(NOW + 5);
  expect(demand(f)).toBe(first);
  expect(peek(f, NOW + 4)).toBeUndefined();
  vi.setSystemTime(NOW + 10);
  expect(peek(f)).toBeUndefined();
  const afterSchedule = demand(f);
  expect(afterSchedule?.entries[0]?.threadRecord.status.scheduledTaskCount).toBe(0);
  expect(afterSchedule?.nextExpiryTs).toBe(RUN_DEADLINE);
  vi.setSystemTime(RUN_DEADLINE);
  expect(peek(f)).toBeUndefined();
  expect(demand(f)?.entries[0]?.threadRecord.status.isStreaming).toBe(false);
});

const coveredRevocations = {
  leave: ({ room }: Fixture) => {
    room.updateMyMembership('leave');
    room.updateMyMembership('join');
  },
  delete: ({ mx, room }: Fixture) => {
    mx.store.removeRoom(room.roomId);
    mx.emit(ClientEvent.DeleteRoom, room.roomId);
    mx.store.storeRoom(room);
    mx.emit(ClientEvent.Room, room);
  },
  'encryption scrub': ({ room }: Fixture, sessionId: string) =>
    scrubAllThreadsPlaintext(sessionId, room.roomId),
  'room cache revocation': ({ room }: Fixture, sessionId: string) =>
    revokeRoomCacheStoreWrites(sessionId, room.roomId),
};
it.each(Object.entries(coveredRevocations))(
  'evicts only the affected room on covered %s',
  async (_, revoke) => {
    const f = fixture();
    const other = { ...f, room: f.makeRoom('!other:example.org') };
    const clean = demand(other);
    await f.add(f.root);
    const first = demand(f)!;
    const sessionId = createSessionId(f.mx.getHomeserverUrl(), USER);
    await revoke(f, sessionId);
    expect(peek(f)).toBeUndefined();
    expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(true);
    expect(peek(other)).toBe(clean);
    expect(demand(f)?.entries[0]).not.toBe(first.entries[0]);
  }
);

it('drops a root hidden by the SDK while the list is absent and restores it on reveal', async () => {
  const f = fixture();
  await f.add(f.root);
  await f.add(f.event('$other'));
  f.state('m.room.member', { membership: 'join' }, AGENT);
  f.state('m.room.power_levels', { users: { [AGENT]: 100 } });
  expect(ids(demand(f)!)).toEqual(['$root', '$other']);
  const setVisibility = (id: string, visible: boolean, ts: number) =>
    f.add(
      f.event(
        id,
        {},
        {
          type: 'm.visibility',
          sender: AGENT,
          origin_server_ts: ts,
          content: { visible, 'm.relates_to': { rel_type: 'm.reference', event_id: '$root' } },
        }
      )
    );
  await setVisibility('$hide', false, NOW);
  expect(f.root.messageVisibility().visible).toBe(false);
  expect(peek(f)).toBeUndefined();
  const hidden = demand(f)!;
  expect(ids(hidden)).toEqual(['$other']);
  expect(peek(f)).toBe(hidden);
  expect(f.facts(ids)).toEqual(['$other']);
  await setVisibility('$reveal', true, NOW + 1);
  expect(f.root.messageVisibility().visible).toBe(true);
  expect(peek(f)).toBeUndefined();
  expect(ids(demand(f)!)).toEqual(['$root', '$other']);
});

it('accepts a locally redacted jobs event and sees its decoded jobs again on cancellation', async () => {
  const f = fixture();
  await f.add(f.root);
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
  );
  const event = f.room.currentState.getStateEvents(MINDROOM_BACKGROUND_JOBS_EVENT, AGENT)!;
  const hasJob = status('hasBackgroundJob');
  expect(hasJob(demand(f)!)).toBe(true);

  event.markLocallyRedacted(
    f.event('$redaction', {}, { type: 'm.room.redaction', redacts: event.getId()! })
  );
  const redacted = demand(f);
  expect(redacted?.entries.map(({ threadRootId }) => threadRootId)).toEqual(['$root']);
  expect(hasJob(redacted!)).toBeFalsy();
  expect(peek(f)).toBe(redacted);

  expect(event.unmarkLocallyRedacted()).toBe(true);
  expect(peek(f)).toBeUndefined();
  expect(hasJob(demand(f)!)).toBe(true);
});

it('publishes a loaded durable removal to accepted discoveries without dropping the rest of the page', async () => {
  const f = fixture();
  const { roomId } = f.room;
  const sessionId = createSessionId(f.mx.getHomeserverUrl(), USER);
  const notify = vi.fn();
  const stop = subscribeAllThreadsInvalidation(sessionId, notify);
  try {
    await f.add(f.root);
    await f.add(f.event('$surviving'));
    const lease = captureAllThreadsWriteLease(sessionId, roomId);
    expect(
      await saveAllThreadsFacts(
        lease,
        new Map(
          ['$root', '$surviving'].map((id) => [
            id,
            { next: { id, activity: NOW, indexed: false, rootTs: ROOT_TS } },
          ])
        )
      )
    ).toEqual(new Map());
    const before = demand(f)!;
    expect(ids(before)).toEqual(['$root', '$surviving']);
    // Seed the durable marker without announcing it to the current client.
    await updateMetaRecord(sessionId, roomId, 'redaction-test', (_row, meta) => {
      meta.put({ metaKey: buildRedactedRelationMetaKey(roomId, '$root') });
      return true;
    });
    expect(peek(f)).toBe(before);

    const { facts } = await loadAllThreadsCheckpoint(sessionId, [roomId]);
    expect(facts.get(roomId)?.map(({ id }) => id)).toEqual(['$surviving']);
    expect.soft(notify).toHaveBeenCalledExactlyOnceWith(roomId);
    expect(peek(f) === undefined).toBe(true);
    expect(ids(demand(f)!)).toEqual(['$surviving']);
  } finally {
    stop();
    await deleteCacheStoreDb(sessionId);
  }
});

it('honors confirmed root removals despite stale SDK copies without bleeding across rooms', async () => {
  const f = fixture();
  const other = { ...f, room: f.makeRoom('!other:example.org') };
  const otherRoot = f.event('$root', { body: 'other room' }, { room_id: other.room.roomId });
  await other.room.addLiveEvents([otherRoot], { addToState: false });
  await f.add(f.root);
  await f.add(f.event('$survivor', { body: 'same room' }));
  const clean = demand(other)!;
  expect(ids(demand(f)!)).toEqual(['$root', '$survivor']);
  const sessionId = createSessionId(f.mx.getHomeserverUrl(), USER);
  try {
    recordAllThreadsRemovals(
      captureCacheStoreWriteLease(sessionId, f.room.roomId),
      new Set(['$root'])
    );
    expect(f.room.findEventById('$root')).toBe(f.root);
    expect(f.facts(ids)).toEqual(['$root', '$survivor']);
    expect(peek(f)).toBeUndefined();
    const repaired = demand(f)!;
    expect(repaired.entries.map((entry) => [entry.threadRootId, entry.rootPreviewText])).toEqual([
      ['$survivor', 'same room'],
    ]);
    expect(peek(f)).toBe(repaired);
    expect(peek(other)).toBe(clean);
    expect(preview(clean)).toBe('other room');
  } finally {
    revokeRoomCacheStoreWrites(sessionId, f.room.roomId);
  }
});

it('falls back to the original root preview when a confirmed edit removal precedes SDK repair', async () => {
  const f = fixture();
  const edit = f.edit('edited');
  await f.add(f.root);
  await f.add(edit);
  expect(preview(demand(f)!)).toBe('edited');
  const sessionId = createSessionId(f.mx.getHomeserverUrl(), USER);
  try {
    recordAllThreadsRemovals(
      captureCacheStoreWriteLease(sessionId, f.room.roomId),
      new Set(['$edit'])
    );
    expect(f.room.findEventById('$root')).toBe(f.root);
    expect(f.room.findEventById('$edit')).toBe(edit);
    expect(f.facts(preview)).toBe('edited');
    expect(peek(f)).toBeUndefined();
    const repaired = demand(f)!;
    expect(ids(repaired)).toEqual(['$root']);
    expect(preview(repaired)).toBe('root');
    expect(peek(f)).toBe(repaired);
  } finally {
    revokeRoomCacheStoreWrites(sessionId, f.room.roomId);
  }
});

it('publishes immutable containers without freezing shared preview localization', async () => {
  const f = fixture();
  await f.add(f.event('$encrypted', { msgtype: 'm.bad.encrypted' }));
  const localization = ENCRYPTED_MESSAGE_PREVIEW.localization;
  expect(Object.isFrozen(localization)).toBe(false);
  const result = demand(f)!;
  expect(result.entries[0]?.threadRecord.presentation.rootPreviewLocalization).toBe(localization);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.entries)).toBe(true);
  expect(Object.isFrozen(localization)).toBe(false);
});

it('evicts trust, storage, and engine generations without a mounted consumer', async () => {
  const f = fixture();
  await silent(f);
  expect(demand(f)?.entries).toHaveLength(1);
  setKnownMindroomAgents(USER, new Set([WRITER]));
  expect(peek(f)).toBeUndefined();
  expect(demand(f)?.entries).toEqual([]);
  revokeCacheStoreWrites(createSessionId(f.mx.getHomeserverUrl(), USER));
  expect(peek(f)).toBeUndefined();
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(true);
  expect(demand(f)).toBeDefined();
  const engine = createSyncEngine({ mx: f.mx });
  try {
    engine.start();
    expect(peek(f)).toBeUndefined();
    expect(demand(f)).toBeDefined();
  } finally {
    engine.stop();
  }
  expect(peek(f)).toBeUndefined();
  expect(demand(f)).toBeDefined(); // No local cache is required to display live results.
  markClientDeactivated(f.mx);
  expect(discovery.hasAcceptedStandaloneDemand(f.mx, USER)).toBe(false);
  expect(peek(f)).toBeUndefined();
  expect(demand(f)).toBeUndefined();
});

it('releases rooms hidden by the account catalogue, without a thread list', async () => {
  const f = fixture();
  const successor = f.makeRoom('!successor:example.org');
  const catalogue = renderHook(() => {
    useBindArchivedRoomsAtom(f.mx);
    useBindReplacedRoomsAtom(f.mx);
  });
  try {
    await f.add(f.root);
    const first = demand(f)!;
    const archive = (archived: boolean) =>
      f.room.addAccountData([
        f.event(
          '$archive',
          {},
          {
            type: 'io.mindroom.archived',
            content: { archived },
          }
        ),
      ]);
    act(() => archive(true));
    expect(demand(f)).toBeUndefined();
    act(() => archive(false));
    expect(peek(f)).toBeUndefined();
    expect(demand(f)?.entries[0]).not.toBe(first.entries[0]);
    await act(() => {
      f.state('m.room.tombstone', { replacement_room: successor.roomId }, '');
      return Promise.resolve();
    });
    expect(demand(f)).toBeUndefined();
    await act(() => {
      successor.updateMyMembership('leave');
      return Promise.resolve();
    });
    expect(peek(f)).toBeUndefined();
    expect(demand(f)).toBeDefined();
  } finally {
    catalogue.unmount();
  }
});
