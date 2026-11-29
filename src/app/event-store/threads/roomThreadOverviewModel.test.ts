import { describe, expect, it } from 'vitest';
import {
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  deserializeThreadFilterState,
  hasActiveThreadFilters,
  hasChosenThreadFilters,
  hasSearchOnlyThreadFilters,
  projectThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';

const makeDefaultState = (overrides?: Partial<ThreadFilterState>): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'natural',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  ...overrides,
});

describe('roomThreadOverviewModel', () => {
  describe('filter state serialization', () => {
    it('round-trips the default filter state', async () => {
      const {
        createDefaultThreadFilterState,
        deserializeThreadFilterState,
        serializeThreadFilterState,
      } = await import('./roomThreadOverviewModel');

      const state = createDefaultThreadFilterState();
      expect(serializeThreadFilterState(state)).toEqual({
        v: 2,
        resolved: 'any',
        snoozed: 'any',
        streaming: 'any',
        scheduled: 'any',
        unread: 'any',
        idle: 'any',
        sortBy: 'lastReply',
        sortDirection: 'desc',
        tags: {},
        freeText: '',
        unsupportedQuery: '',
        statusMode: 'and',
        forMe: false,
      });
      expect(deserializeThreadFilterState(serializeThreadFilterState(state))).toEqual(state);
    });

    it('round-trips non-default filters, sort state, tags, search, and OR mode', async () => {
      const { deserializeThreadFilterState, serializeThreadFilterState } =
        await import('./roomThreadOverviewModel');
      const state = makeDefaultState({
        resolved: 'include',
        snoozed: 'include',
        streaming: 'exclude',
        scheduled: 'include',
        unread: 'exclude',
        idle: 'include',
        sortBy: 'lastReply',
        sortDirection: 'asc',
        freeText: 'hello',
        statusMode: 'or',
        tags: new Map([
          ['blocked', 'exclude'],
          ['needs-review', 'include'],
        ]),
      });

      expect(deserializeThreadFilterState(serializeThreadFilterState(state))).toEqual(state);
    });

    it('sanitizes malformed persisted filter state', async () => {
      const { deserializeThreadFilterState } = await import('./roomThreadOverviewModel');

      const result = deserializeThreadFilterState({
        v: 1,
        resolved: 'bad',
        streaming: 'include',
        scheduled: 'exclude',
        unread: 123,
        idle: 'any',
        sortBy: 'bad',
        sortDirection: 'bad',
        tags: {
          priority: 'include',
          ignored: 'any',
          blocked: 'exclude',
          invalid: 'wat',
        },
        searchQuery: 42,
        statusMode: 'wat',
      });

      expect(result).toEqual({
        resolved: 'any',
        snoozed: 'exclude',
        streaming: 'include',
        scheduled: 'exclude',
        unread: 'any',
        idle: 'any',
        sortBy: 'lastReply',
        sortDirection: 'desc',
        tags: new Map([
          ['blocked', 'exclude'],
          ['priority', 'include'],
        ]),
        freeText: '',
        unsupportedQuery: '',
        statusMode: 'and',
      });
    });

    it('reads a stored filter state without a snoozed key as excluding snoozed threads', async () => {
      const { deserializeThreadFilterState, serializeThreadFilterState } =
        await import('./roomThreadOverviewModel');
      const stored = { ...serializeThreadFilterState(makeDefaultState()) } as Record<
        string,
        unknown
      >;
      delete stored.snoozed;

      expect(deserializeThreadFilterState(stored).snoozed).toBe('exclude');
      expect(deserializeThreadFilterState({ ...stored, snoozed: 'bad' }).snoozed).toBe('exclude');
      expect(deserializeThreadFilterState({ ...stored, snoozed: 'any' }).snoozed).toBe('any');
      // A v1 state stored its filters as a query too; one without is:snoozed excludes them.
      expect(
        deserializeThreadFilterState({ ...stored, v: 1, searchQuery: '-is:resolved' })
      ).toMatchObject({ resolved: 'exclude', snoozed: 'exclude' });
      expect(
        deserializeThreadFilterState({ ...stored, v: 1, searchQuery: 'is:snoozed' }).snoozed
      ).toBe('include');
      const { snoozed: _ignored, ...withoutSnoozed } = makeDefaultState();
      expect(serializeThreadFilterState(withoutSnoozed as ThreadFilterState).snoozed).toBe(
        'exclude'
      );
    });
  });

  describe('filter state helpers', () => {
    it('does not count the default snoozed exclusion of an old stored state as a filter', async () => {
      const {
        deserializeThreadFilterState,
        hasActiveThreadFilters,
        hasChosenThreadFilters,
        isRoomThreadOverviewActive,
      } = await import('./roomThreadOverviewModel');
      // Stored before snoozing existed: every status any, natural sort, no snoozed key.
      const stored = deserializeThreadFilterState({
        v: 2,
        resolved: 'any',
        streaming: 'any',
        scheduled: 'any',
        unread: 'any',
        idle: 'any',
        sortBy: 'natural',
        sortDirection: 'desc',
        tags: {},
      });

      expect(stored.snoozed).toBe('exclude');
      expect(hasActiveThreadFilters(stored)).toBe(true);
      expect(hasChosenThreadFilters(stored)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, stored)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, { ...stored, snoozed: 'include' })).toBe(true);
      expect(isRoomThreadOverviewActive(undefined, { ...stored, resolved: 'exclude' })).toBe(true);
    });

    it('counts For me as an active choice only when enabled', async () => {
      const {
        createDefaultThreadFilterState,
        hasActiveThreadFilters,
        hasChosenThreadFilters,
        resetThreadFilterState,
      } = await import('./roomThreadOverviewModel');
      const defaults = createDefaultThreadFilterState();
      const active = { ...defaults, forMe: true };
      expect(hasActiveThreadFilters(active)).toBe(true);
      expect(hasChosenThreadFilters(active)).toBe(true);
      expect(defaults.forMe).toBe(false);
      expect(resetThreadFilterState().forMe).toBe(false);
    });

    it('cycles natural/last-reply sort modes in the UI order', async () => {
      const { cycleSortMode } = await import('./roomThreadOverviewModel');

      expect(cycleSortMode(makeDefaultState({ sortBy: 'natural' }))).toEqual({
        sortBy: 'lastReply',
        sortDirection: 'desc',
      });
      expect(
        cycleSortMode(makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }))
      ).toEqual({
        sortBy: 'lastReply',
        sortDirection: 'asc',
      });
      expect(
        cycleSortMode(makeDefaultState({ sortBy: 'lastReply', sortDirection: 'asc' }))
      ).toEqual({
        sortBy: 'natural',
        sortDirection: 'desc',
      });
    });

    it('detects active/default room-overview states', async () => {
      const {
        createDefaultThreadFilterState,
        hasActiveThreadFilters,
        isOrModeStatusChip,
        isRoomThreadOverviewActive,
        resetThreadFilterState,
      } = await import('./roomThreadOverviewModel');

      const defaultState = createDefaultThreadFilterState();
      expect(hasActiveThreadFilters(defaultState)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, defaultState)).toBe(true);
      expect(isRoomThreadOverviewActive('$thread', defaultState)).toBe(false);
      expect(resetThreadFilterState()).toEqual(defaultState);

      const workingState = makeDefaultState({
        streaming: 'include',
        scheduled: 'include',
        statusMode: 'or',
      });
      expect(hasActiveThreadFilters(workingState)).toBe(true);
      expect(isOrModeStatusChip(workingState, 'streaming')).toBe(true);
      expect(isOrModeStatusChip(workingState, 'resolved')).toBe(false);
    });

    it('counts only the filters that just the search query shows', async () => {
      const { hasSearchOnlyThreadFilters } = await import('./roomThreadOverviewModel');

      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'exclude' }))).toBe(false);
      expect(
        hasSearchOnlyThreadFilters(makeDefaultState({ tags: new Map([['review', 'include']]) }))
      ).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ people: ['@a:x'] }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ freeText: 'deploy' }))).toBe(true);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unsupportedQuery: 'foo:bar' }))).toBe(
        true
      );
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unread: 'include' }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'include' }))).toBe(false);
    });
  });

  describe('tag filter helpers', () => {
    it('adds, removes, and counts tag filters', async () => {
      const { addTagFilter, collectAvailableRoomTags, removeTagFilter } =
        await import('./roomThreadOverviewModel');

      const defaultState = makeDefaultState();
      const added = addTagFilter(defaultState, 'blocked');
      expect(added.tags.get('blocked')).toBe('include');
      expect(removeTagFilter(added, 'blocked').tags.has('blocked')).toBe(false);

      expect(
        collectAvailableRoomTags(
          new Map([
            ['$a', { tags: { resolved: {}, priority: {} } }],
            ['$b', { tags: { blocked: {}, priority: {} } }],
            ['$c', { tags: null }],
          ])
        )
      ).toEqual(['blocked', 'priority', 'resolved']);
    });
  });

  describe('thread ordering helpers', () => {
    it('applies frozen order while preserving new live ids', async () => {
      const { applyFrozenThreadOrder } = await import('./roomThreadOverviewModel');

      expect(applyFrozenThreadOrder(['$c', '$missing', '$a'], ['$a', '$b', '$c', '$d'])).toEqual([
        '$c',
        '$a',
        '$b',
        '$d',
      ]);
    });

    it('creates stable sort-control signatures', async () => {
      const { createThreadSortControlSignature } = await import('./roomThreadOverviewModel');
      const state = makeDefaultState({
        tags: new Map([
          ['z', 'include'],
          ['a', 'exclude'],
        ]),
      });

      expect(createThreadSortControlSignature({ state, searchQuery: 'needle' })).toContain(
        '"searchQuery":"needle"'
      );
      expect(createThreadSortControlSignature({ state })).toBe(
        createThreadSortControlSignature({
          state: makeDefaultState({
            tags: new Map([
              ['a', 'exclude'],
              ['z', 'include'],
            ]),
          }),
        })
      );
    });
  });

  it('projects away only agent-only statuses in a room without agents', async () => {
    const { projectThreadFilterState } = await import('./roomThreadOverviewModel');
    const state = makeDefaultState({
      resolved: 'exclude',
      unread: 'include',
      streaming: 'include',
      scheduled: 'exclude',
      idle: 'include',
      time: { kind: 'within', days: 7 },
    });
    expect(projectThreadFilterState(state, false)).toEqual({
      ...state,
      streaming: 'any',
      scheduled: 'any',
      idle: 'any',
    });
    expect(projectThreadFilterState(state, true)).toBe(state);
  });
});

it.each([
  ['all', 'any', 'any', 'any'],
  ['needsYou', 'exclude', 'exclude', 'any'],
  ['done', 'include', 'any', 'any'],
  ['working', 'exclude', 'exclude', 'include'],
  ['later', 'exclude', 'any', 'any'],
] as const)(
  'migrates the legacy %s tab and preserves every non-status filter',
  (tab, resolved, snoozed, streaming) => {
    const state = makeDefaultState({
      resolved: 'include',
      snoozed: 'include',
      streaming: 'exclude',
      scheduled: 'include',
      unread: 'exclude',
      idle: 'include',
      statusMode: 'or',
      people: ['@sample:example.org'],
      rooms: ['!sample:example.org'],
      tags: new Map([['sample', 'include']]),
      freeText: 'sample',
      unsupportedQuery: 'from:sample',
      forMe: true,
      time: { kind: 'olderThan', days: 7 },
      sortBy: 'lastReply',
      sortDirection: 'asc',
    });
    const migrated = deserializeThreadFilterState({ ...serializeThreadFilterState(state), tab });
    expect(migrated).toEqual({
      ...state,
      resolved,
      snoozed,
      streaming,
      scheduled: 'any',
      unread: 'any',
      idle: 'any',
      statusMode: 'and',
    });
    expect(serializeThreadFilterState(migrated)).not.toHaveProperty('tab');
  }
);

describe('space rooms filter persistence and projection', () => {
  it('deduplicates, sorts, and round-trips rooms, keeps them in agentless rooms, and clears on reset', async () => {
    const {
      createDefaultThreadFilterState,
      serializeThreadFilterState,
      deserializeThreadFilterState,
      resetThreadFilterState,
      projectThreadFilterState,
    } = await import('./roomThreadOverviewModel');

    const withRooms = {
      ...createDefaultThreadFilterState(),
      rooms: ['!b:example.org', '!a:example.org', '!b:example.org'],
    };
    const serialized = serializeThreadFilterState(withRooms);
    expect(serialized.rooms).toEqual(['!a:example.org', '!b:example.org']);
    expect(deserializeThreadFilterState(serialized).rooms).toEqual([
      '!a:example.org',
      '!b:example.org',
    ]);
    expect(
      deserializeThreadFilterState({
        ...serialized,
        rooms: ['!z:example.org', 42, '!a:example.org', '!z:example.org'],
      }).rooms
    ).toEqual(['!a:example.org', '!z:example.org']);
    expect(
      serializeThreadFilterState({ ...createDefaultThreadFilterState(), rooms: [] }).rooms
    ).toBeUndefined();
    expect(deserializeThreadFilterState({ ...serialized, rooms: [] }).rooms).toBeUndefined();

    expect(projectThreadFilterState(withRooms, false).rooms).toEqual(withRooms.rooms);
    expect(resetThreadFilterState().rooms).toBeUndefined();
  });
});

describe('room defaults and time filters', () => {
  it('provides fresh view-specific defaults', () => {
    expect(createDefaultRoomThreadFilterState('compact')).toEqual({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      snoozed: 'exclude',
      sortBy: 'lastReply',
      sortDirection: 'desc',
      forMe: false,
    });
    for (const view of ['threads', 'space'] as const) {
      expect(createDefaultRoomThreadFilterState(view)).toEqual(createDefaultThreadFilterState());
    }
    expect(createDefaultRoomThreadFilterState('compact').tags).not.toBe(
      createDefaultRoomThreadFilterState('compact').tags
    );
  });

  it.each([
    { kind: 'within', days: 1 },
    { kind: 'olderThan', days: 3650 },
  ] as const)('round-trips $kind $days', (time) => {
    const state = { ...createDefaultThreadFilterState(), time };
    const serialized = serializeThreadFilterState(state);
    expect(serialized.time).toEqual(time);
    expect(deserializeThreadFilterState(serialized)).toEqual(state);
  });

  it.each([
    null,
    { kind: 'around', days: 1 },
    { kind: 'within', days: '3' },
    { kind: 'within', days: 0 },
    { kind: 'within', days: 3.5 },
    { kind: 'olderThan', days: 3651 },
    { kind: 'olderThan', days: Infinity },
  ])('drops invalid time %j', (time) => {
    expect(deserializeThreadFilterState({ v: 2, time })).not.toHaveProperty('time');
  });

  it('treats time as a chosen filter with its own control and freezes by its exact value', () => {
    const base = createDefaultThreadFilterState();
    const time = { kind: 'within', days: 1 } as const;
    const state = { ...base, time };
    expect(serializeThreadFilterState(base)).not.toHaveProperty('time');
    expect(hasActiveThreadFilters(state)).toBe(true);
    expect(hasChosenThreadFilters(state)).toBe(true);
    expect(hasSearchOnlyThreadFilters(state)).toBe(false);
    const signature = createThreadSortControlSignature({ state });
    expect(signature).not.toBe(createThreadSortControlSignature({ state: base }));
    expect(signature).not.toBe(
      createThreadSortControlSignature({ state: { ...base, time: { ...time, days: 2 } } })
    );
    expect(signature).not.toBe(
      createThreadSortControlSignature({ state: { ...base, time: { ...time, kind: 'olderThan' } } })
    );
    for (const agents of [true, false]) {
      expect(projectThreadFilterState(state, agents).time).toEqual(time);
    }
  });
});
