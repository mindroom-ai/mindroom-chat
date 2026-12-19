import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as idb from 'idb';
import {
  clearKeptPastes,
  forgetPastesOutsideDraft,
  keepPasteText,
  readKeptPasteTexts,
} from './keptPastes';
import { captureDraftGeneration, clearRoomInputDrafts } from './roomInputDrafts';
import { deferred } from '../threads/open/test-utils/deferred';

vi.mock('idb', { spy: true });

const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const ROOM_DRAFT = JSON.stringify([ALICE, '!room:example.org']);
const THREAD_DRAFT = JSON.stringify([ALICE, '!room:example.org', '$thread']);
const LOG = 'line\n'.repeat(30_000);

afterEach(async () => {
  await clearKeptPastes(ALICE);
  await clearKeptPastes(BOB);
});

describe('kept paste texts', () => {
  it('gives back the text kept for a paste, and nothing for one never kept', async () => {
    await keepPasteText(ALICE, ROOM_DRAFT, 'mindroom-paste-a1b2c3.txt', LOG);
    const texts = await readKeptPasteTexts(ALICE, [
      'mindroom-paste-a1b2c3.txt',
      'mindroom-paste-ffffff.txt',
    ]);
    expect([...texts.keys()]).toEqual(['mindroom-paste-a1b2c3.txt']);
    expect(texts.get('mindroom-paste-a1b2c3.txt')).toBe(LOG);
  });

  it("keeps each account's and draft's pastes apart", async () => {
    await keepPasteText(BOB, ROOM_DRAFT, 'mindroom-paste-a1b2c3.txt', 'bob');
    expect((await readKeptPasteTexts(ALICE, ['mindroom-paste-a1b2c3.txt'])).size).toBe(0);

    await keepPasteText(ALICE, ROOM_DRAFT, 'mindroom-paste-d4e5f6.txt', 'secret room text');
    expect(
      (await readKeptPasteTexts(ALICE, ['mindroom-paste-d4e5f6.txt'], THREAD_DRAFT)).size
    ).toBe(0);
    expect(
      (await readKeptPasteTexts(ALICE, ['mindroom-paste-d4e5f6.txt'], ROOM_DRAFT)).get(
        'mindroom-paste-d4e5f6.txt'
      )
    ).toBe('secret room text');
  });

  it('forgets the pastes a draft no longer holds, and only that draft’s', async () => {
    await keepPasteText(ALICE, ROOM_DRAFT, 'mindroom-paste-000001.txt', 'sent');
    await keepPasteText(ALICE, ROOM_DRAFT, 'mindroom-paste-000002.txt', 'still in the draft');
    await keepPasteText(ALICE, THREAD_DRAFT, 'mindroom-paste-000003.txt', 'in a thread draft');
    await forgetPastesOutsideDraft(ALICE, ROOM_DRAFT, new Set(['mindroom-paste-000002.txt']));
    const texts = await readKeptPasteTexts(ALICE, [
      'mindroom-paste-000001.txt',
      'mindroom-paste-000002.txt',
      'mindroom-paste-000003.txt',
    ]);
    expect([...texts.keys()].sort()).toEqual([
      'mindroom-paste-000002.txt',
      'mindroom-paste-000003.txt',
    ]);
  });

  it("forgets every paste of an account at sign-out, and no other account's", async () => {
    await keepPasteText(ALICE, ROOM_DRAFT, 'mindroom-paste-000001.txt', 'alice');
    await keepPasteText(ALICE, THREAD_DRAFT, 'mindroom-paste-000002.txt', 'alice');
    await keepPasteText(BOB, ROOM_DRAFT, 'mindroom-paste-000003.txt', 'bob');
    await clearKeptPastes(ALICE);
    const names = ['mindroom-paste-000001.txt', 'mindroom-paste-000002.txt'];
    expect((await readKeptPasteTexts(ALICE, names)).size).toBe(0);
    expect((await readKeptPasteTexts(BOB, ['mindroom-paste-000003.txt'])).size).toBe(1);
  });

  it('does not recreate a paste if sign-out clears it while opening IndexedDB for recovery', async () => {
    const { openDB } = await vi.importActual<typeof idb>('idb');
    const release = deferred<void>();
    const delayedOpen = vi.spyOn(idb, 'openDB').mockImplementationOnce(async (...args) => {
      await release.promise;
      return openDB(...args);
    });
    const fileName = 'mindroom-paste-000001.txt';
    const keep = keepPasteText(ALICE, THREAD_DRAFT, fileName, LOG, captureDraftGeneration(ALICE));
    try {
      clearRoomInputDrafts(ALICE);
      await clearKeptPastes(ALICE);
    } finally {
      release.resolve();
      await keep;
      delayedOpen.mockRestore();
    }
    expect((await readKeptPasteTexts(ALICE, [fileName])).size).toBe(0);
  });
});
