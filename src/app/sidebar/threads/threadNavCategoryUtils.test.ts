import { describe, expect, it, vi } from 'vitest';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import {
  matchesSidebarThreadInvolvement,
  partitionLiveThreadWorkflow,
} from '../../threads/page/liveThreadWorkflow';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import type { ThreadSignals } from '../../threads/cross-room/threadSignals';
import { buildLiveThreadDockRows, MAX_SIDEBAR_THREADS } from './threadNavCategoryUtils';

const makeEntry = ({
  key,
  lastActivityTs,
  isInvolved = true,
  isForUser = isInvolved,
  isResolved = false,
  roomId = key,
}: {
  key: string;
  lastActivityTs: number;
  isInvolved?: boolean;
  isForUser?: boolean;
  isResolved?: boolean;
  roomId?: string;
}): CrossRoomThreadIndexEntry =>
  ({
    key,
    roomId,
    lastActivityTs,
    isInvolved,
    isForUser,
    isUnread: false,
    hasAttention: false,
    isResolved,
    roomName: key,
    threadRootId: key,
  }) as CrossRoomThreadIndexEntry;

describe('matchesSidebarThreadInvolvement', () => {
  const entries = [
    makeEntry({ key: 'involved', lastActivityTs: 1 }),
    makeEntry({ key: 'unrelated', lastActivityTs: 2, isInvolved: false }),
    makeEntry({ key: 'pinned', lastActivityTs: 3, isInvolved: false }),
    makeEntry({
      key: 'attributed',
      lastActivityTs: 4,
      isInvolved: false,
      isForUser: true,
    }),
  ];
  const pinned = new Set(['pinned']);

  it('keeps only involved threads, pins, and attributed agent posts when For me is on', () => {
    expect(entries.filter((entry) => matchesSidebarThreadInvolvement(entry, true, pinned))).toEqual(
      [entries[0], entries[2], entries[3]]
    );
  });

  it('leaves all threads unchanged when For me is off', () => {
    expect(
      entries.filter((entry) => matchesSidebarThreadInvolvement(entry, false, pinned))
    ).toEqual(entries);
  });
});

type SectionEntryOptions = {
  key: string;
  lastActivityTs?: number;
  rootTs?: number;
  oldestTs?: number;
  isUnread?: boolean;
  replyCount?: number;
  isStreaming?: boolean;
  hasPendingSend?: boolean;
  isResolved?: boolean;
  resolvedTs?: number;
  snoozedUntilTs?: number;
  scheduledTaskCount?: number;
  nextScheduledTs?: number;
  roomId?: string;
};

const makeSectionEntry = ({
  key,
  lastActivityTs = 0,
  rootTs,
  oldestTs,
  isUnread = false,
  replyCount = 0,
  isStreaming = false,
  hasPendingSend = false,
  isResolved = false,
  resolvedTs,
  snoozedUntilTs,
  scheduledTaskCount = 0,
  nextScheduledTs,
  roomId = key,
}: SectionEntryOptions): CrossRoomThreadIndexEntry =>
  ({
    ...makeEntry({ key, lastActivityTs, isResolved, roomId }),
    isUnread,
    ...(rootTs !== undefined ? { rootTs } : {}),
    ...(resolvedTs !== undefined ? { resolvedTs } : {}),
    ...(snoozedUntilTs !== undefined ? { snoozedUntilTs } : {}),
    threadRecord: {
      status: {
        isResolved,
        isUnread,
        snoozedUntilTs,
        isStreaming,
        hasPendingSend,
        scheduledTaskCount,
        nextScheduledTs,
        replyCount,
      },
      eventBounds: { oldestTs },
    },
  }) as CrossRoomThreadIndexEntry;

const NO_SIGNALS = (): ThreadSignals | undefined => undefined;

const sectionKeys = (sections: ReturnType<typeof buildLiveThreadDockRows>['sections']) =>
  sections.map(({ id, rows }) => [id, rows.map(({ entry }) => entry.key)]);

const dock = (
  entries: CrossRoomThreadIndexEntry[],
  {
    now = 100,
    pins = [],
    signalsOf = NO_SIGNALS,
  }: {
    now?: number;
    pins?: string[];
    signalsOf?: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined;
  } = {}
) =>
  buildLiveThreadDockRows(
    partitionLiveThreadWorkflow(entries, new Map(), undefined, new Set(pins), now, signalsOf)
      .scoped,
    pins
  );

describe('Live threads dock order and counts', () => {
  it('reserves room for older Working threads in both layouts without displacing pins', () => {
    const idle = Array.from({ length: MAX_SIDEBAR_THREADS + 5 }, (_, i) =>
      makeSectionEntry({ key: `idle-${i}`, lastActivityTs: i + 3 })
    );
    const pin = makeSectionEntry({ key: 'pin', lastActivityTs: 1 });
    const job = makeSectionEntry({ key: 'job', lastActivityTs: 2 });
    job.threadRecord.status.hasBackgroundJob = true;

    const { flat, sections, totals } = dock([...idle, pin, job], { pins: [pin.key] });
    expect(totals).toEqual({ idle: idle.length + 1, working: 1 });
    expect(flat).toHaveLength(MAX_SIDEBAR_THREADS);
    expect(flat[0]?.entry).toBe(pin);
    expect(flat.at(-1)?.entry).toBe(job);
    expect(new Set(sections.flatMap(({ rows }) => rows))).toEqual(new Set(flat));
  });

  it('keeps pins first in saved order and sorts the others by latest activity in the flat list', () => {
    const oldestPin = makeSectionEntry({ key: 'old-pin', lastActivityTs: 1 });
    const newestPin = makeSectionEntry({
      key: 'new-pin',
      lastActivityTs: 2,
      isStreaming: true,
    });
    const older = makeSectionEntry({ key: 'older', lastActivityTs: 3 });
    const newer = makeSectionEntry({ key: 'newer', lastActivityTs: 4 });
    const { flat, sections } = dock([older, newestPin, newer, oldestPin], {
      pins: [oldestPin.key, newestPin.key],
    });
    expect(flat).toMatchObject([
      { entry: oldestPin, section: 'idle' },
      { entry: newestPin, section: 'working' },
      { entry: newer, section: 'idle' },
      { entry: older, section: 'idle' },
    ]);
    expect(sectionKeys(sections)).toEqual([
      ['idle', ['old-pin', 'newer', 'older']],
      ['working', ['new-pin']],
    ]);
  });

  it('ages an idle thread into Quiet and does not remove a quiet-aged pin', () => {
    const thread = makeSectionEntry({ key: 'old', lastActivityTs: 100 });
    const now = 101 + QUIET_AFTER_MS;
    expect(dock([thread], { now }).flat).toEqual([]);
    expect(dock([thread], { now, pins: [thread.key] }).flat.map(({ entry }) => entry)).toEqual([
      thread,
    ]);
  });

  it('orders Working by when each thread started, whatever its replies do', () => {
    const older = makeSectionEntry({ key: 'older', isStreaming: true, rootTs: 100 });
    const newer = makeSectionEntry({ key: 'newer', isStreaming: true, rootTs: 200 });
    const unloadedRoot = makeSectionEntry({
      key: 'unloaded',
      isStreaming: true,
      oldestTs: 150,
    });
    const working = (entries: CrossRoomThreadIndexEntry[]) =>
      sectionKeys(dock(entries, { now: 1000 }).sections);

    expect(working([older, newer, unloadedRoot])).toEqual([
      ['working', ['newer', 'unloaded', 'older']],
    ]);
    // The streamed reply of the older thread moves its activity, not its place.
    expect(working([{ ...older, lastActivityTs: 999 }, newer, unloadedRoot])).toEqual([
      ['working', ['newer', 'unloaded', 'older']],
    ]);
  });

  it('orders Idle by when its last run finished, not when its reply started streaming', () => {
    // The reply started at 100 (its activity) and its last edit, the run's end, came at 300.
    const finished = makeSectionEntry({ key: 'finished', lastActivityTs: 100 });
    // A reply sent at 150 and edited at 200.
    const news = makeSectionEntry({ key: 'news', lastActivityTs: 150 });
    const plain = makeSectionEntry({ key: 'plain', lastActivityTs: 250 });
    const signals = new Map([
      [finished.key, { newsTs: 300, outcome: { ts: 300 } }],
      [news.key, { newsTs: 200 }],
    ]);

    expect(
      sectionKeys(
        dock([news, plain, finished], {
          now: 1000,
          signalsOf: (entry) => signals.get(entry.key) as ThreadSignals | undefined,
        }).sections
      )
    ).toEqual([['idle', ['finished', 'plain', 'news']]]);
  });

  it('orders Idle by a newer message over an older run outcome', () => {
    // An agent run ended at 10; a person wrote at 50, and no agent answered.
    const stale = makeSectionEntry({ key: 'stale', lastActivityTs: 50 });
    const other = makeSectionEntry({ key: 'other', lastActivityTs: 30 });
    const signals = new Map([[stale.key, { newsTs: 50, outcome: { ts: 10 } }]]);

    expect(
      sectionKeys(
        dock([other, stale], {
          now: 1000,
          signalsOf: (entry) => signals.get(entry.key) as ThreadSignals | undefined,
        }).sections
      )
    ).toEqual([['idle', ['stale', 'other']]]);
  });
});

describe('shared workflow precedence', () => {
  it('puts streaming threads in Working even if snoozed, but not if resolved', () => {
    const entries = [
      makeSectionEntry({ key: 'done', isResolved: true, isStreaming: true }),
      makeSectionEntry({ key: 'streaming', snoozedUntilTs: 1000, isStreaming: true }),
      makeSectionEntry({ key: 'later', snoozedUntilTs: 1000 }),
    ];
    expect(sectionKeys(dock(entries).sections)).toEqual([['working', ['streaming']]]);
  });
  it('includes snoozed background work, but approval wins over snooze and streaming', () => {
    const job = makeSectionEntry({ key: 'job', snoozedUntilTs: 1000 });
    const approval = makeSectionEntry({ key: 'approval', isStreaming: true, snoozedUntilTs: 1000 });
    job.threadRecord.status.hasBackgroundJob = true;
    approval.threadRecord.status.hasBackgroundApproval = true;
    expect(sectionKeys(dock([job, approval]).sections)).toEqual([
      ['idle', ['approval']],
      ['working', ['job']],
    ]);
  });
});

describe('the Live threads dock projection', () => {
  it('carries waiting kinds within Open and Working without altering For me', () => {
    const open = makeSectionEntry({ key: 'discussion' });
    const question = makeSectionEntry({ key: 'question', scheduledTaskCount: 1 });
    const working = {
      ...makeSectionEntry({ key: 'working', isStreaming: true }),
      isForUser: false,
    };
    const signalsOf = vi.fn(({ key }: CrossRoomThreadIndexEntry) => ({
      mentionedMe: false,
      newCount: 0,
      newSenderIds: [],
      automation: false,
      ...(key === 'question' && {
        pendingQuestion: {
          eventId: '$q',
          senderId: '@agent:server',
          text: 'Continue?',
          options: [],
        },
      }),
      ...(key === 'working' && {
        pendingApproval: {} as NonNullable<ThreadSignals['pendingApproval']>,
      }),
    }));
    const pins = new Set<string>();
    const { scoped } = partitionLiveThreadWorkflow(
      [open, question, working],
      new Map(),
      undefined,
      pins,
      100,
      signalsOf
    );
    expect(scoped.map(({ section, waitingKind }) => [section, waitingKind])).toEqual([
      ['idle', undefined],
      ['idle', 'question'],
      ['working', 'approval'],
    ]);
    expect(signalsOf.mock.calls.map(([entry]) => entry.key)).toEqual([
      'discussion',
      'question',
      'working',
    ]);
    expect(
      scoped
        .filter(({ entry }) => matchesSidebarThreadInvolvement(entry, true, pins))
        .map(({ entry }) => entry.key)
    ).toEqual(['discussion', 'question']);
  });

  it('counts Open elsewhere in a nested, multi-parent scope before capping either layout', () => {
    const now = 1_000_000;
    const parents = new Map([
      ['nested', new Set(['focus'])],
      ['inside', new Set(['nested', 'other'])],
    ]);
    const candidate = (key: string, roomId: string, lastActivityTs: number, isStreaming = false) =>
      makeSectionEntry({ key, roomId, lastActivityTs, isStreaming });
    const inside = [candidate('working', 'inside', 500, true), candidate('idle', 'inside', 100)];
    const outside = Array.from({ length: MAX_SIDEBAR_THREADS + 5 }, (_, index) =>
      candidate(`outside-${index}`, 'outside', 900 + index)
    );
    const result = partitionLiveThreadWorkflow(
      [...inside, ...outside],
      parents,
      'focus',
      new Set(),
      now,
      () => undefined
    );
    expect(result.outsideNeedsYou.map(({ key }) => key)).toEqual(outside.map(({ key }) => key));
    const rows = buildLiveThreadDockRows(result.scoped, [], 2);
    expect(rows.totals).toEqual({ idle: 1, working: 1 });
    expect(rows.flat.map(({ entry }) => entry.key)).toEqual(['working', 'idle']);
    expect(sectionKeys(rows.sections)).toEqual([
      ['idle', ['idle']],
      ['working', ['working']],
    ]);
  });
});
