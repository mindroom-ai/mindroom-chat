// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import type { Page } from '@playwright/test';
import { createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  seedRoomOverviewState,
} from '../../../../e2e/helpers/matrix';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { getRoomViewModeStorageKey, getStoredRoomViewMode } from '../../navigation/roomViewMode';
import { getRoomThreadFilterStorageKey, roomThreadFilterAtomFamily } from './roomThreadFilterState';

const userId = '@reader:example.org';
const activeUserId = '@active:example.org';
const roomId = '!project/notes:example.org';
const sessionId = 'session';
const all = {
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'lastReply',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  forMe: false,
};
const defaults = createDefaultThreadFilterState();

// Playwright runs the callback with browser globals, not with its module's bindings.
const runSeedScript = (script: (input: unknown) => void, input: unknown) => {
  runInNewContext(
    `(${script.toString()})(input)`,
    { input: structuredClone(input), localStorage, window, StorageEvent },
    { timeout: 1000 }
  );
};

const expectFilter = (
  actual: ThreadFilterState | null,
  overrides: Partial<ThreadFilterState> = {}
) => {
  expect(actual).toEqual({ ...all, ...overrides });
};

describe('e2e room overview filter seed', () => {
  beforeEach(() => localStorage.clear());

  it.each([
    ['implicit All', undefined],
    ['explicit All', {}],
    ['resolved exclusion', { resolved: 'exclude' }],
    ['resolved and snoozed exclusions', { resolved: 'exclude', snoozed: 'exclude' }],
    ['sidebar text', { freeText: 'unrelated saved query' }],
    ['ascending Space sort', { sortDirection: 'asc' }],
    ['focused room natural sort', { sortBy: 'natural', snoozed: 'exclude' }],
    ['natural sort with snoozed visible', { sortBy: 'natural' }],
    ['glass room before showing resolved', { snoozed: 'exclude' }],
  ] as const)('decodes %s for the requested and active users', async (_, overrides) => {
    const filterState = overrides ? { ...defaults, ...overrides } : undefined;
    localStorage.setItem(
      'mindroom_multi_account_store',
      JSON.stringify({
        activeSessionId: sessionId,
        sessions: [{ sessionId, userId: activeUserId }],
      })
    );
    const store = createStore();
    const atoms = [userId, activeUserId].map((id) => roomThreadFilterAtomFamily(id, roomId));
    const unsubscribe = atoms.map((atom) => store.sub(atom, () => undefined));
    const page = { addInitScript: vi.fn(), evaluate: vi.fn(runSeedScript) } as unknown as Page;

    try {
      expect(atoms.map((atom) => store.get(atom))).toEqual([null, null]);
      await seedRoomOverviewState({ page, roomId, userId, viewMode: 'compact', filterState });
      atoms.forEach((atom) => expectFilter(store.get(atom), overrides));
      expect(localStorage.getItem(getRoomViewModeStorageKey(sessionId, roomId))).toBe('"compact"');
    } finally {
      unsubscribe.forEach((stop) => stop());
    }
  });

  it.each([
    ['all', undefined],
    ['exclude-resolved', { resolved: 'exclude' }],
  ] as const)('replays the %s init seed before login', async (label, overrides) => {
    const roomId = `!before/login-${label}:example.org`;
    const filterState = overrides ? { ...defaults, ...overrides } : undefined;
    const addInitScript = vi.fn<typeof runSeedScript>();
    const page = { addInitScript, evaluate: vi.fn(runSeedScript) } as unknown as Page;
    await seedRoomOverviewState({ page, roomId, userId, filterState });

    // Replay only the registered script into empty storage, without the evaluate write.
    localStorage.clear();
    expect(addInitScript).toHaveBeenCalledTimes(1);
    runSeedScript(...addInitScript.mock.calls[0]!);

    expectFilter(createStore().get(roomThreadFilterAtomFamily(userId, roomId)), overrides);
    expect(localStorage.getItem(getRoomViewModeStorageKey(sessionId, roomId))).toBeNull();
    expect(getStoredRoomViewMode(sessionId, roomId)).toBe('threaded');
    const stored: unknown = JSON.parse(
      localStorage.getItem(getRoomThreadFilterStorageKey(userId, roomId)) ?? 'null'
    );
    expect(stored).toMatchObject({ v: 2, tags: {}, freeText: '' });
    expect(stored).not.toHaveProperty('searchQuery');
  });
});
